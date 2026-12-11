import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { signAccessToken } from '../src/auth/jwt.js';
import {
  createPasswordConcurrencyLimiter,
  generateOpaqueToken,
  hashPasswordArgon2id,
  sha256Hex,
  verifyPasswordHash,
} from '../src/auth/password.js';
import { createBoundedRateLimiter } from '../src/auth/rateLimiter.js';
import { createAuthService } from '../src/auth/service.js';
import {
  AuthServiceError,
  type AccountEnv,
  type ApprovedAppRole,
  type AuthClientType,
  type AuthDbPool,
  type AuthPoolClient,
} from '../src/auth/types.js';
import { validateEnv, type ServerConfig } from '../src/config/env.js';

const FORBIDDEN_IDEM_KEYS = new Set([
  'transferTicket',
  'transfer_ticket',
  'transferTicketHash',
  'transfer_ticket_hash',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'password',
  'passwordHash',
  'password_hash',
  'secret',
  'token',
]);

function assertNoSecretKeysInIdempotency(val: unknown, loc = '$'): void {
  if (Array.isArray(val)) {
    val.forEach((item, idx) => assertNoSecretKeysInIdempotency(item, `${loc}[${idx}]`));
    return;
  }
  if (val !== null && typeof val === 'object') {
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (FORBIDDEN_IDEM_KEYS.has(k)) {
        throw new Error(`MOCK_CHECK_23514_FORBIDDEN_IDEMPOTENCY_KEY:${loc}.${k}`);
      }
      assertNoSecretKeysInIdempotency(v, `${loc}.${k}`);
    }
  }
}

interface MemUser {
  id: string;
  email: string;
  passwordHash: string;
  passwordAlgo: 'argon2id' | 'scrypt' | 'pending_reset';
  authVersion: number;
  accountEnv: AccountEnv;
  disabledAt: number | null;
}

interface MemRole {
  userId: string;
  role: ApprovedAppRole;
  linkedEntityId: string;
  active: boolean;
  mustChangePassword: boolean;
}

interface MemStudent {
  idSiswa: string;
  authUserId: string;
  nis: string;
  nama: string;
  kelas: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credentialState: 'PENDING_MIGRATION' | 'PROVISIONED' | 'PIN_PRINTED' | 'ACTIVE' | 'LOCKED';
  stableRuangId: string;
  stablePhysicalRoomId: string;
}

interface MemProctor {
  idPengawas: string;
  authUserId: string;
  nama: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credentialState: 'PENDING_MIGRATION' | 'PROVISIONED' | 'PIN_PRINTED' | 'ACTIVE' | 'LOCKED';
  isTeacher: boolean;
  isProctor: boolean;
  assignedMapel: string[];
  staffNip: string | null;
}

interface MemSession {
  id: string;
  userId: string;
  sessionFamilyId: string;
  sessionVersion: number;
  accountEnv: AccountEnv;
  appRole: ApprovedAppRole;
  clientType: AuthClientType;
  deviceId: string;
  deviceLabel: string | null;
  ipAddress: string | null;
  status: 'ACTIVE' | 'FENCED' | 'REVOKED' | 'EXPIRED';
  fencedAt: number | null;
  lastReauthAt: number | null;
  lastSeenAt: number;
  expiresAt: number;
  createdAt: number;
}

interface MemRefreshToken {
  id: string;
  sessionId: string;
  sessionFamilyId: string;
  userId: string;
  tokenHash: string;
  deviceId: string;
  requestIdHash: string | null;
  parentTokenId: string | null;
  status: 'ACTIVE' | 'ROTATED' | 'REVOKED' | 'EXPIRED';
  rotatedAt: number | null;
  recoveryUsedAt: number | null;
  expiresAt: number;
}

interface MemTransfer {
  id: string;
  targetUserId: string;
  fencedSessionId: string;
  authorizedBy: string;
  ticketHash: string;
  status: 'ISSUED' | 'CONSUMED' | 'EXPIRED' | 'REVOKED' | 'CANCELLED';
  holdActive: boolean;
  expiresAt: number;
}

interface MemIdempotencyEntry {
  key: string;
  actorUserId: string;
  actorSessionId: string | null;
  actionName: string;
  idempotencyKeyHash: string;
  requestFingerprintHash: string;
  status: 'RESERVED' | 'COMPLETED';
  committedReserved?: boolean;
  responseStatus: number;
  responseBody: Record<string, unknown>;
  waiterPromise: Promise<void>;
  waiterResolve: () => void;
}

interface MemToctouHooks {
  onBeforeAcquire?: (userId: string) => void;
  onBeforeRecordReauth?: (userId: string) => void;
  onBeforeChangePassword?: (userId: string) => void;
  onBeforeSensitiveTx?: (userId: string) => void;
}

interface MemState {
  clockMs: number;
  toctouHooks?: MemToctouHooks | undefined;
  users: Map<string, MemUser>;
  roles: Map<string, MemRole>;
  students: Map<string, MemStudent>;
  proctors: Map<string, MemProctor>;
  sessions: Map<string, MemSession>;
  refreshTokens: Map<string, MemRefreshToken>;
  transfers: Map<string, MemTransfer>;
  idempotency: Map<string, MemIdempotencyEntry>;
  rateLimits: Map<string, { failureCount: number; windowStart: number; lockedUntil: number | null }>;
  revocationEvents: Array<{ targetUserId: string; eventType: string; authVersion: number }>;
  proctorRooms: Map<string, Set<string>>; // proctor authUserId -> allowed physicalRoomId / roomId
  auditLogs: Array<{ eventType: string; userId: string | null; reason?: string }>;
  resolveStudentTokenBehavior?: (token: string) => Record<string, unknown>;
}

function createMemState(nowMs = Date.parse('2026-11-29T06:00:00.000Z')): MemState {
  return {
    clockMs: nowMs,
    users: new Map(),
    roles: new Map(),
    students: new Map(),
    proctors: new Map(),
    sessions: new Map(),
    refreshTokens: new Map(),
    transfers: new Map(),
    idempotency: new Map(),
    rateLimits: new Map(),
    revocationEvents: [],
    proctorRooms: new Map(),
    auditLogs: [],
  };
}

function createTransactionalMockPool(state: MemState): AuthDbPool {
  // Serializes critical critical sections just like Postgres FOR UPDATE / unique constraint checks
  let mutexQueue: Promise<void> = Promise.resolve();

  async function withLock<T>(fn: () => T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const prev = mutexQueue;
    mutexQueue = mutexQueue.then(() => next);
    await prev;
    try {
      return fn();
    } finally {
      release();
    }
  }

  function findActiveSession(userId: string): MemSession | undefined {
    for (const s of state.sessions.values()) {
      if (s.userId === userId && s.status === 'ACTIVE' && s.fencedAt === null && s.expiresAt > state.clockMs) {
        return s;
      }
    }
    return undefined;
  }

  function revokeFamily(sessionFamilyId: string, reason: string): void {
    for (const s of state.sessions.values()) {
      if (s.sessionFamilyId === sessionFamilyId && (s.status === 'ACTIVE' || s.status === 'FENCED')) {
        s.status = 'REVOKED';
        s.fencedAt = s.fencedAt ?? state.clockMs;
        const u = state.users.get(s.userId);
        if (u) u.authVersion += 1;
      }
    }
    for (const t of state.refreshTokens.values()) {
      if (t.sessionFamilyId === sessionFamilyId && (t.status === 'ACTIVE' || t.status === 'ROTATED')) {
        t.status = 'REVOKED';
      }
    }
    state.auditLogs.push({ eventType: reason, userId: null, reason });
  }

  function releasePendingTransfersForUser(userId: string): void {
    for (const tr of state.transfers.values()) {
      if (tr.targetUserId === userId && tr.holdActive) {
        tr.holdActive = false;
        if (tr.status === 'ISSUED') {
          tr.status = tr.expiresAt <= state.clockMs ? 'EXPIRED' : 'REVOKED';
        }
      }
    }
  }

  type IdemClaimOutcome =
    | { outcome: 'NONE' }
    | { outcome: 'CLAIMED'; entry: MemIdempotencyEntry }
    | { outcome: 'REPLAY'; responseBody: Record<string, unknown> }
    | { outcome: 'CONFLICT'; code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' | 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' }
    | { outcome: 'WAIT'; waiter: Promise<void> };

  function tryClaimIdempotency(
    actionName: string,
    actorUid: string | null,
    actorSid: string | null,
    idemKeyHash: string | null,
    fpHash: string | null
  ): IdemClaimOutcome {
    if (!idemKeyHash) return { outcome: 'NONE' };
    if (!actorUid || !actorSid || !fpHash) return { outcome: 'CONFLICT', code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' };
    const mapKey = idemKeyHash;
    const existing = state.idempotency.get(mapKey);
    if (existing) {
      if (
        existing.actorUserId !== actorUid ||
        existing.actionName !== actionName ||
        (existing.actorSessionId ?? null) !== (actorSid ?? null) ||
        existing.requestFingerprintHash !== fpHash
      ) {
        return { outcome: 'CONFLICT', code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' };
      }
      if (existing.status === 'RESERVED') {
        if (existing.committedReserved) {
          return { outcome: 'CONFLICT', code: 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' };
        }
        return { outcome: 'WAIT', waiter: existing.waiterPromise };
      }
      return { outcome: 'REPLAY', responseBody: structuredClone(existing.responseBody) };
    }
    let resolveFn!: () => void;
    const waiterPromise = new Promise<void>((res) => {
      resolveFn = res;
    });
    const entry: MemIdempotencyEntry = {
      key: mapKey,
      actorUserId: actorUid,
      actorSessionId: actorSid,
      actionName,
      idempotencyKeyHash: idemKeyHash,
      requestFingerprintHash: fpHash,
      status: 'RESERVED',
      responseStatus: 200,
      responseBody: {},
      waiterPromise,
      waiterResolve: resolveFn,
    };
    state.idempotency.set(mapKey, entry);
    return { outcome: 'CLAIMED', entry };
  }

  function completeIdempotency(
    entry: MemIdempotencyEntry | null,
    responseStatus: number,
    body: Record<string, unknown>,
    verify?: { actorUid: string | null; actorSid: string | null; actionName: string; fpHash: string | null }
  ): void {
    if (!entry) return;
    if (
      verify &&
      (entry.actorUserId !== verify.actorUid ||
        (entry.actorSessionId ?? null) !== (verify.actorSid ?? null) ||
        entry.actionName !== verify.actionName ||
        entry.requestFingerprintHash !== verify.fpHash ||
        entry.status !== 'RESERVED')
    ) {
      throw new Error('IDEMPOTENCY_FINALIZE_BINDING_MISMATCH');
    }
    assertNoSecretKeysInIdempotency(body);
    entry.status = 'COMPLETED';
    entry.committedReserved = false;
    entry.responseStatus = responseStatus;
    entry.responseBody = structuredClone(body);
    entry.waiterResolve();
  }

  function abortIdempotency(entry: MemIdempotencyEntry | null): void {
    if (!entry) return;
    const cur = state.idempotency.get(entry.key);
    if (cur === entry && cur.status === 'RESERVED') {
      state.idempotency.delete(entry.key);
      entry.waiterResolve();
    }
  }

  function extractIdemFields(payload: Record<string, unknown>, actorUidOverride?: string): {
    actorUid: string | null;
    actorSid: string | null;
    idemKeyHash: string | null;
    fpHash: string | null;
  } {
    const actorUid =
      actorUidOverride ??
      (typeof payload.actor_user_id === 'string'
        ? payload.actor_user_id
        : typeof payload.caller_user_id === 'string'
          ? payload.caller_user_id
          : null);
    const actorSid =
      typeof payload.actor_session_id === 'string'
        ? payload.actor_session_id
        : typeof payload.caller_session_id === 'string'
          ? payload.caller_session_id
          : null;
    const idemKeyHash = typeof payload.idempotency_key_hash === 'string' && payload.idempotency_key_hash.length > 0 ? payload.idempotency_key_hash : null;
    const fpHash = typeof payload.request_fingerprint_hash === 'string' && payload.request_fingerprint_hash.length > 0 ? payload.request_fingerprint_hash : null;
    return { actorUid, actorSid, idemKeyHash, fpHash };
  }

  function claimSyncOrError(actionName: string, payload: Record<string, unknown>): {
    earlyResult?: Record<string, unknown>;
    entry: MemIdempotencyEntry | null;
  } {
    const { actorUid, actorSid, idemKeyHash, fpHash } = extractIdemFields(payload);
    const res = tryClaimIdempotency(actionName, actorUid, actorSid, idemKeyHash, fpHash);
    if (res.outcome === 'CONFLICT') {
      return { earlyResult: { ok: false, code: res.code }, entry: null };
    }
    if (res.outcome === 'REPLAY') {
      return { earlyResult: { ok: true, idempotent_replay: true, response_body: res.responseBody }, entry: null };
    }
    if (res.outcome === 'WAIT') {
      return { earlyResult: { ok: false, code: 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' }, entry: null };
    }
    return { entry: res.outcome === 'CLAIMED' ? res.entry : null };
  }

  function revokeUserSessions(userId: string, reason: string): void {
    for (const s of state.sessions.values()) {
      if (s.userId === userId && s.status === 'ACTIVE') {
        s.status = 'REVOKED';
        s.fencedAt = s.fencedAt ?? state.clockMs;
      }
    }
    for (const t of state.refreshTokens.values()) {
      if (t.userId === userId && (t.status === 'ACTIVE' || t.status === 'ROTATED')) {
        t.status = 'REVOKED';
      }
    }
    const u = state.users.get(userId);
    if (u) u.authVersion += 1;
    state.auditLogs.push({ eventType: reason, userId, reason });
  }

  function execLoginPrepare(opRaw: string, params: unknown[]): Record<string, unknown> {
    const op = opRaw.toUpperCase();

    if (op === 'GET_PASSWORD_HASH') {
      const uid = String(params[0] ?? '');
      const u = state.users.get(uid);
      if (!u || u.disabledAt !== null) return { found: false };
      return { found: true, password_hash: u.passwordHash, password_algo: u.passwordAlgo, auth_version: u.authVersion };
    }

    if (op === 'RESET') {
      const rk = typeof params[0] === 'string' ? params[0] : null;
      if (rk) state.rateLimits.delete(rk);
      return { allowed: true, retry_after_seconds: 0 };
    }

    if (op === 'FAIL') {
      const fIdentKey = typeof params[0] === 'string' ? params[0] : null;
      const fIpKey = typeof params[1] === 'string' ? params[1] : null;
      const pairs: Array<[string | null, number, number]> = [
        [fIdentKey, Number(params[2] ?? 5), Number(params[5] ?? 300)],
        [fIpKey, Number(params[3] ?? 200), Number(params[5] ?? 300)],
      ];
      const windowMs = Number(params[4] ?? 60) * 1000;
      let retry = 0;
      for (const [k, maxF, coolSec] of pairs) {
        if (!k) continue;
        const cur = state.rateLimits.get(k);
        const resetWin = !cur || state.clockMs - cur.windowStart > windowMs;
        const nextCount = resetWin ? 1 : cur.failureCount + 1;
        const nextWin = resetWin ? state.clockMs : cur.windowStart;
        const lockUntil = nextCount >= maxF ? state.clockMs + coolSec * 1000 : cur?.lockedUntil ?? null;
        state.rateLimits.set(k, { failureCount: nextCount, windowStart: nextWin, lockedUntil: lockUntil });
        if (lockUntil && lockUntil > state.clockMs) {
          retry = Math.max(retry, Math.ceil((lockUntil - state.clockMs) / 1000));
        }
      }
      return { allowed: retry === 0, retry_after_seconds: retry };
    }

    // PREPARE: params = [cleanIdent, roleHint || null, identKey, ipKey, 5, 200, 60, 300]
    const pIdent = typeof params[0] === 'string' ? params[0] : '';
    const pRoleHint = typeof params[1] === 'string' ? params[1].toUpperCase() : null;
    const pIdentKey = typeof params[2] === 'string' ? params[2] : null;
    const pIpKey = typeof params[3] === 'string' ? params[3] : null;
    for (const k of [pIdentKey, pIpKey]) {
      if (!k) continue;
      const rl = state.rateLimits.get(k);
      if (rl?.lockedUntil && rl.lockedUntil > state.clockMs) {
        return { allowed: false, retry_after_seconds: Math.ceil((rl.lockedUntil - state.clockMs) / 1000) };
      }
    }

    const norm = pIdent.trim().toLowerCase();
    const resolveStudent = (): Record<string, unknown> | null => {
      for (const s of state.students.values()) {
        const u = state.users.get(s.authUserId);
        const r = state.roles.get(s.authUserId);
        if (!u || !r || !r.active || r.role !== 'SISWA' || u.disabledAt !== null) continue;
        if (s.status !== 'AKTIF' || s.credentialState === 'LOCKED') continue;
        if (
          s.username.toLowerCase() === norm ||
          s.idSiswa.toLowerCase() === norm ||
          s.nis.toLowerCase() === norm ||
          u.email.toLowerCase() === norm
        ) {
          return {
            found: true,
            user_id: u.id,
            auth_email: u.email,
            password_hash: u.passwordHash,
            password_algo: u.passwordAlgo,
            auth_version: u.authVersion,
            account_env: u.accountEnv,
            role: 'SISWA',
            linked_entity_id: s.idSiswa,
            display_name: s.nama,
            kelas: s.kelas,
            credential_state: s.credentialState,
            must_change_password: r.mustChangePassword,
            is_teacher: false,
            is_proctor: false,
            assigned_mapel: [],
          };
        }
      }
      return null;
    };

    const resolveStaff = (): Record<string, unknown> | null => {
      for (const p of state.proctors.values()) {
        const u = state.users.get(p.authUserId);
        const r = state.roles.get(p.authUserId);
        if (!u || !r || !r.active || (r.role !== 'GURU' && r.role !== 'PENGAWAS') || u.disabledAt !== null) continue;
        if (p.status !== 'AKTIF' || p.credentialState === 'LOCKED') continue;
        if (
          p.username.toLowerCase() === norm ||
          p.idPengawas.toLowerCase() === norm ||
          (p.staffNip && p.staffNip.toLowerCase() === norm) ||
          u.email.toLowerCase() === norm
        ) {
          if (pRoleHint === 'GURU' && !p.isTeacher) continue;
          if (pRoleHint === 'PENGAWAS' && !p.isProctor) continue;
          return {
            found: true,
            user_id: u.id,
            auth_email: u.email,
            password_hash: u.passwordHash,
            password_algo: u.passwordAlgo,
            auth_version: u.authVersion,
            account_env: u.accountEnv,
            role: pRoleHint === 'PENGAWAS' && p.isProctor ? 'PENGAWAS' : pRoleHint === 'GURU' && p.isTeacher ? 'GURU' : r.role,
            linked_entity_id: p.idPengawas,
            display_name: p.nama,
            kelas: null,
            credential_state: p.credentialState,
            must_change_password: r.mustChangePassword,
            is_teacher: p.isTeacher,
            is_proctor: p.isProctor,
            assigned_mapel: p.assignedMapel,
          };
        }
      }
      return null;
    };

    const resolveAdmin = (): Record<string, unknown> | null => {
      for (const r of state.roles.values()) {
        if (!r.active || r.role !== 'ADMIN') continue;
        const u = state.users.get(r.userId);
        if (!u || u.disabledAt !== null) continue;
        if (u.email.toLowerCase() === norm || r.linkedEntityId.toLowerCase() === norm) {
          return {
            found: true,
            user_id: u.id,
            auth_email: u.email,
            password_hash: u.passwordHash,
            password_algo: u.passwordAlgo,
            auth_version: u.authVersion,
            account_env: u.accountEnv,
            role: 'ADMIN',
            linked_entity_id: r.linkedEntityId,
            display_name: r.linkedEntityId,
            kelas: null,
            credential_state: 'ACTIVE',
            must_change_password: r.mustChangePassword,
            is_teacher: false,
            is_proctor: false,
            assigned_mapel: [],
          };
        }
      }
      return null;
    };

    const resolved =
      pRoleHint === 'SISWA'
        ? resolveStudent()
        : pRoleHint === 'GURU' || pRoleHint === 'PENGAWAS'
          ? resolveStaff()
          : pRoleHint === 'ADMIN'
            ? resolveAdmin()
            : resolveStudent() ?? resolveStaff() ?? resolveAdmin();

    return { allowed: true, retry_after_seconds: 0, resolved: resolved ?? { found: false } };
  }

  function execSessionLifecycle(action: string, payload: Record<string, unknown>): Record<string, unknown> {
    if (action === 'ACQUIRE') {
      const userId = String(payload.user_id);
      state.toctouHooks?.onBeforeAcquire?.(userId);
      const u = state.users.get(userId);
      const r = state.roles.get(userId);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!u || !r || !r.active || u.disabledAt !== null) {
        return { acquired: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || u.authVersion !== expectedAuthVer) {
        state.auditLogs.push({ eventType: 'LOGIN_TOCTOU_REJECTED', userId, reason: 'STALE_AUTH_VERSION' });
        return { acquired: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      const reqAppRole = String(payload.app_role) as ApprovedAppRole;
      if (reqAppRole === 'SISWA') {
        const stu = [...state.students.values()].find((x) => x.authUserId === userId);
        if (r.role !== 'SISWA') return { acquired: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
        if (!stu || stu.status !== 'AKTIF' || stu.credentialState === 'LOCKED') {
          return { acquired: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
        }
      } else if (reqAppRole === 'GURU' || reqAppRole === 'PENGAWAS') {
        const proc = [...state.proctors.values()].find((x) => x.authUserId === userId);
        if (r.role !== 'GURU' && r.role !== 'PENGAWAS') return { acquired: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
        if (
          !proc ||
          proc.status !== 'AKTIF' ||
          proc.credentialState === 'LOCKED' ||
          (reqAppRole === 'GURU' && !proc.isTeacher) ||
          (reqAppRole === 'PENGAWAS' && !proc.isProctor)
        ) {
          state.auditLogs.push({ eventType: 'LOGIN_TOCTOU_REJECTED', userId, reason: 'STALE_AUTHORIZATION' });
          return { acquired: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
        }
      } else if (reqAppRole === 'ADMIN') {
        if (r.role !== 'ADMIN') return { acquired: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }

      const existing = findActiveSession(userId);
      const ticketHash =
        typeof payload.transfer_ticket_hash === 'string' && payload.transfer_ticket_hash.length > 0
          ? payload.transfer_ticket_hash
          : null;
      let pendingHold: MemTransfer | undefined;
      for (const tr of state.transfers.values()) {
        if (tr.targetUserId === userId && tr.holdActive) {
          pendingHold = tr;
          break;
        }
      }

      if (ticketHash) {
        let matched: MemTransfer | undefined;
        for (const tr of state.transfers.values()) {
          if (tr.ticketHash === ticketHash && tr.targetUserId === userId) {
            matched = tr;
            break;
          }
        }
        if (!matched || !matched.holdActive || matched.status !== 'ISSUED' || matched.expiresAt <= state.clockMs) {
          return { acquired: false, code: 'INVALID_OR_EXPIRED_TRANSFER_TICKET' };
        }
        if (existing) {
          return {
            acquired: false,
            code: 'ACTIVE_SESSION_EXISTS',
            active_session_summary: {
              client_type: existing.clientType,
              started_at: new Date(existing.createdAt).toISOString(),
              expires_at: new Date(existing.expiresAt).toISOString(),
            },
          };
        }
        matched.status = 'CONSUMED';
        matched.holdActive = false;
      } else {
        if (existing) {
          return {
            acquired: false,
            code: 'ACTIVE_SESSION_EXISTS',
            active_session_summary: {
              client_type: existing.clientType,
              started_at: new Date(existing.createdAt).toISOString(),
              expires_at: new Date(existing.expiresAt).toISOString(),
            },
          };
        }
        if (pendingHold) {
          if (pendingHold.expiresAt <= state.clockMs || pendingHold.status !== 'ISSUED') {
            return { acquired: false, code: 'SUPERVISED_TRANSFER_TICKET_EXPIRED' };
          }
          return { acquired: false, code: 'SUPERVISED_TRANSFER_REQUIRED' };
        }
      }

      const sessId = crypto.randomUUID();
      const famId = crypto.randomUUID();
      const ttlMs = Number(payload.session_ttl_seconds ?? 43_200) * 1000;
      const appRole = String(payload.app_role) as ApprovedAppRole;
      if (r.role === 'GURU' || r.role === 'PENGAWAS') {
        r.role = appRole;
      }

      const sess: MemSession = {
        id: sessId,
        userId,
        sessionFamilyId: famId,
        sessionVersion: 1,
        accountEnv: u.accountEnv,
        appRole,
        clientType: String(payload.client_type) as AuthClientType,
        deviceId: String(payload.device_id),
        deviceLabel: typeof payload.device_label === 'string' ? payload.device_label : null,
        ipAddress: typeof payload.ip_address === 'string' ? payload.ip_address : null,
        status: 'ACTIVE',
        fencedAt: null,
        lastReauthAt: null,
        lastSeenAt: state.clockMs,
        expiresAt: state.clockMs + ttlMs,
        createdAt: state.clockMs,
      };
      state.sessions.set(sessId, sess);

      const rtId = crypto.randomUUID();
      state.refreshTokens.set(rtId, {
        id: rtId,
        sessionId: sessId,
        sessionFamilyId: famId,
        userId,
        tokenHash: String(payload.refresh_token_hash),
        deviceId: sess.deviceId,
        requestIdHash: null,
        parentTokenId: null,
        status: 'ACTIVE',
        rotatedAt: null,
        recoveryUsedAt: null,
        expiresAt: state.clockMs + ttlMs,
      });

      return {
        acquired: true,
        session_id: sessId,
        session_version: 1,
        auth_version: u.authVersion,
        account_env: u.accountEnv,
        expires_at: new Date(sess.expiresAt).toISOString(),
      };
    }

    if (action === 'LOGOUT') {
      const userId = typeof payload.user_id === 'string' ? payload.user_id : null;
      const sessionId = typeof payload.session_id === 'string' ? payload.session_id : null;
      const rtHash = typeof payload.refresh_token_hash === 'string' ? payload.refresh_token_hash : null;
      let targetSid = sessionId;
      if (!targetSid && rtHash) {
        for (const t of state.refreshTokens.values()) {
          if (t.tokenHash === rtHash) {
            targetSid = t.sessionId;
            break;
          }
        }
      }
      if (targetSid) {
        const s = state.sessions.get(targetSid);
        if (s && (!userId || s.userId === userId)) {
          s.status = 'REVOKED';
          s.fencedAt = s.fencedAt ?? state.clockMs;
          for (const t of state.refreshTokens.values()) {
            if (t.sessionId === s.id && (t.status === 'ACTIVE' || t.status === 'ROTATED')) {
              t.status = 'REVOKED';
            }
          }
        }
      }
      return { ok: true, logged_out: true };
    }

    if (action === 'RECORD_REAUTH') {
      const uid = String(payload.user_id);
      state.toctouHooks?.onBeforeRecordReauth?.(uid);
      const u = state.users.get(uid);
      const r = state.roles.get(uid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!u || !r || !r.active || u.disabledAt !== null) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || u.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      const s = state.sessions.get(String(payload.session_id));
      if (!s || s.userId !== uid || s.status !== 'ACTIVE' || s.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      s.lastReauthAt = state.clockMs;
      return { ok: true, last_reauth_at: new Date(state.clockMs).toISOString() };
    }

    if (action === 'LIST_ACTIVE_SESSIONS') {
      const callerSid = String(payload.caller_session_id);
      const callerUid = String(payload.caller_user_id);
      const callerSess = state.sessions.get(callerSid);
      const callerRole = state.roles.get(callerUid);
      if (!callerSess || callerSess.status !== 'ACTIVE' || !callerRole?.active) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      const list = [...state.sessions.values()]
        .filter((s) => s.status === 'ACTIVE' && s.fencedAt === null && s.expiresAt > state.clockMs)
        .filter((s) => callerRole.role === 'ADMIN' || callerRole.role === 'PENGAWAS' || s.userId === callerUid)
        .map((s) => ({
          session_id: s.id,
          user_id: s.userId,
          app_role: s.appRole,
          client_type: s.clientType,
          device_id: s.deviceId,
          device_label: s.deviceLabel,
          status: s.status,
          created_at: new Date(s.createdAt).toISOString(),
          last_seen_at: new Date(s.lastSeenAt).toISOString(),
          expires_at: new Date(s.expiresAt).toISOString(),
          account_env: s.accountEnv,
        }));
      return { ok: true, sessions: list };
    }

    if (action === 'SYNC_STAFF_ROLE') {
      const uid = String(payload.user_id);
      const sid = String(payload.session_id);
      const targetRole = String(payload.target_role) as 'GURU' | 'PENGAWAS';
      const s = state.sessions.get(sid);
      const r = state.roles.get(uid);
      const p = [...state.proctors.values()].find((x) => x.authUserId === uid);
      const u = state.users.get(uid);
      if (!s || s.userId !== uid || s.status !== 'ACTIVE' || !r?.active || !p || !u) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (targetRole === 'GURU' && !p.isTeacher) return { ok: false, code: 'FORBIDDEN' };
      if (targetRole === 'PENGAWAS' && !p.isProctor) return { ok: false, code: 'FORBIDDEN' };
      r.role = targetRole;
      s.appRole = targetRole;
      s.sessionVersion += 1;
      return {
        ok: true,
        switched: true,
        user_id: uid,
        session_id: sid,
        session_version: s.sessionVersion,
        auth_version: u.authVersion,
        account_env: u.accountEnv,
        role: targetRole,
        linked_entity_id: p.idPengawas,
        is_teacher: p.isTeacher,
        is_proctor: p.isProctor,
        assigned_mapel: p.assignedMapel,
      };
    }

    if (action === 'AUTHORIZE_TRANSFER') {
      const callerUid = String(payload.caller_user_id);
      const callerSid = String(payload.caller_session_id);
      const targetUid = String(payload.target_user_id);
      const callerSess = state.sessions.get(callerSid);
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN' && callerRole.role !== 'PENGAWAS') {
        return { ok: false, code: 'TRANSFER_FORBIDDEN_ROLE' };
      }
      const reauthWinMs = Number(payload.reauth_window_seconds ?? 300) * 1000;
      const reauthOk =
        Boolean(payload.reauth_verified_by_server) ||
        (callerSess.lastReauthAt !== null && state.clockMs - callerSess.lastReauthAt <= reauthWinMs);
      if (!reauthOk) return { ok: false, code: 'REAUTH_REQUIRED' };

      const idem = claimSyncOrError('AUTHORIZE_TRANSFER', payload);
      if (idem.earlyResult) return idem.earlyResult;

      const fail = (code: string) => {
        abortIdempotency(idem.entry);
        return { ok: false, code };
      };

      const targetRole = state.roles.get(targetUid);
      if (!targetRole?.active) return fail('TARGET_ACCOUNT_NOT_FOUND');

      if (callerRole.role === 'PENGAWAS') {
        if (targetRole.role !== 'SISWA') return fail('PROCTOR_ONLY_TRANSFERS_STUDENTS');
        const stu = [...state.students.values()].find((x) => x.authUserId === targetUid);
        const allowedSet = state.proctorRooms.get(callerUid);
        const inScope =
          stu &&
          allowedSet &&
          (allowedSet.has(stu.stableRuangId) || allowedSet.has(stu.stablePhysicalRoomId));
        if (!inScope) return fail('PROCTOR_OUT_OF_SCOPE');
      }

      const active = findActiveSession(targetUid);
      const priorHold = [...state.transfers.values()].find((tr) => tr.targetUserId === targetUid && tr.holdActive);
      if (!active && !priorHold) return fail('NO_ACTIVE_SESSION_TO_TRANSFER');

      let fencedSessionId = priorHold?.fencedSessionId ?? '';
      if (active) {
        active.status = 'FENCED';
        active.fencedAt = state.clockMs;
        fencedSessionId = active.id;
        for (const t of state.refreshTokens.values()) {
          if (t.sessionId === active.id && (t.status === 'ACTIVE' || t.status === 'ROTATED')) {
            t.status = 'REVOKED';
          }
        }
        const u = state.users.get(targetUid);
        if (u && targetRole.role === 'ADMIN') {
          u.authVersion += 1;
          state.revocationEvents.push({ targetUserId: targetUid, eventType: 'ADMIN_SESSION_TRANSFERRED', authVersion: u.authVersion });
        }
      }

      releasePendingTransfersForUser(targetUid);

      const trId = crypto.randomUUID();
      const expMs = state.clockMs + 300_000;
      state.transfers.set(trId, {
        id: trId,
        targetUserId: targetUid,
        fencedSessionId,
        authorizedBy: callerUid,
        ticketHash: String(payload.transfer_ticket_hash),
        status: 'ISSUED',
        holdActive: true,
        expiresAt: expMs,
      });

      const safeMeta = {
        transferred: true,
        transferId: trId,
        fencedSessionId,
        targetUserId: targetUid,
        transferTicketExpiresAt: new Date(expMs).toISOString(),
        answerContinuityContract: {
          oldDeviceLocalIndexedDb: 'PRESERVE_DO_NOT_WIPE',
          fencedSessionCanRegainAuthority: false,
          pendingAnswerReconcileContract: 'SL4_SL6_SCOPED_SUPERVISED_RECONCILE_ONLY',
          offlineDestroyedDeviceGuarantee: 'NOT_GUARANTEED_BY_SL3_ALONE',
        },
      };
      completeIdempotency(idem.entry, 200, safeMeta);
      return {
        ok: true,
        transfer_id: trId,
        fenced_session_id: fencedSessionId,
        target_user_id: targetUid,
        transfer_ticket_expires_at: new Date(expMs).toISOString(),
        idempotent_replay: false,
      };
    }

    if (action === 'CANCEL_TRANSFER') {
      const callerUid = String(payload.caller_user_id);
      const callerSid = String(payload.caller_session_id);
      const targetUid = String(payload.target_user_id);
      const callerSess = state.sessions.get(callerSid);
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN' && callerRole.role !== 'PENGAWAS') {
        return { ok: false, code: 'TRANSFER_FORBIDDEN_ROLE' };
      }
      const reauthWinMs = Number(payload.reauth_window_seconds ?? 300) * 1000;
      const reauthOk =
        Boolean(payload.reauth_verified_by_server) ||
        (callerSess.lastReauthAt !== null && state.clockMs - callerSess.lastReauthAt <= reauthWinMs);
      if (!reauthOk) return { ok: false, code: 'REAUTH_REQUIRED' };

      const idem = claimSyncOrError('CANCEL_TRANSFER', payload);
      if (idem.earlyResult) return idem.earlyResult;

      const fail = (code: string) => {
        abortIdempotency(idem.entry);
        return { ok: false, code };
      };

      const targetRole = state.roles.get(targetUid);
      if (!targetRole?.active) return fail('TARGET_ACCOUNT_NOT_FOUND');

      if (callerRole.role === 'PENGAWAS') {
        if (targetRole.role !== 'SISWA') return fail('PROCTOR_ONLY_TRANSFERS_STUDENTS');
        const stu = [...state.students.values()].find((x) => x.authUserId === targetUid);
        const allowedSet = state.proctorRooms.get(callerUid);
        const inScope =
          stu &&
          allowedSet &&
          (allowedSet.has(stu.stableRuangId) || allowedSet.has(stu.stablePhysicalRoomId));
        if (!inScope) return fail('PROCTOR_OUT_OF_SCOPE');
      }

      const pendingHold = [...state.transfers.values()].find((tr) => tr.targetUserId === targetUid && tr.holdActive);
      if (!pendingHold) return fail('NO_PENDING_TRANSFER_FOUND');

      pendingHold.holdActive = false;
      pendingHold.status = 'CANCELLED';

      const safeMeta = {
        cancelled: true,
        transferId: pendingHold.id,
        targetUserId: targetUid,
        status: 'CANCELLED',
      };
      completeIdempotency(idem.entry, 200, safeMeta);
      return {
        ok: true,
        cancelled: true,
        transfer_id: pendingHold.id,
        target_user_id: targetUid,
        status: 'CANCELLED',
        idempotent_replay: false,
      };
    }

    if (action === 'REVOKE_SESSION') {
      const callerUid = String(payload.caller_user_id);
      const callerSid = String(payload.caller_session_id);
      const targetUid = String(payload.target_user_id);
      const callerSess = state.sessions.get(callerSid);
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN') {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const reauthOk =
        Boolean(payload.reauth_verified_by_server) ||
        (callerSess.lastReauthAt !== null && state.clockMs - callerSess.lastReauthAt <= 300_000);
      if (!reauthOk) return { ok: false, code: 'REAUTH_REQUIRED' };

      const idem = claimSyncOrError('REVOKE_SESSION', payload);
      if (idem.earlyResult) return idem.earlyResult;

      const fail = (code: string) => {
        abortIdempotency(idem.entry);
        return { ok: false, code };
      };

      const active = findActiveSession(targetUid);
      const pendingHold = [...state.transfers.values()].find((tr) => tr.targetUserId === targetUid && tr.holdActive);
      if (!active && !pendingHold) return fail('NO_ACTIVE_SESSION_TO_REVOKE');

      revokeUserSessions(targetUid, String(payload.reason ?? 'ADMIN_REVOKE_SESSION'));
      releasePendingTransfersForUser(targetUid);
      const targetRole = state.roles.get(targetUid);
      const u = state.users.get(targetUid)!;
      if (targetRole?.role === 'ADMIN') {
        state.revocationEvents.push({ targetUserId: targetUid, eventType: 'ADMIN_SESSION_REVOKED', authVersion: u.authVersion });
      }
      const safeMeta = {
        revoked: true,
        revokedSessionId: active?.id ?? pendingHold?.fencedSessionId ?? null,
        authVersion: u.authVersion,
      };
      completeIdempotency(idem.entry, 200, safeMeta);
      return {
        ok: true,
        revoked_session_id: safeMeta.revokedSessionId,
        auth_version: u.authVersion,
        idempotent_replay: false,
      };
    }

    return { ok: false, code: 'UNSUPPORTED_ACTION' };
  }

  function execRefreshRotate(params: unknown[]): Record<string, unknown> {
    const tokenHash = String(params[0]);
    const nextTokenHash = String(params[1]);
    const deviceId = typeof params[2] === 'string' ? params[2] : null;
    const reqIdHash = typeof params[3] === 'string' ? params[3] : null;
    const ttlMs = Number(params[5] ?? 43_200) * 1000;
    const recWindowMs = Number(params[6] ?? 15) * 1000;

    let rt: MemRefreshToken | undefined;
    for (const t of state.refreshTokens.values()) {
      if (t.tokenHash === tokenHash) {
        rt = t;
        break;
      }
    }
    if (!rt) return { ok: false, code: 'INVALID_REFRESH_TOKEN' };

    const sess = state.sessions.get(rt.sessionId);
    const u = state.users.get(rt.userId);
    const r = state.roles.get(rt.userId);
    if (!sess || !u || !r || !r.active || u.disabledAt !== null || sess.status !== 'ACTIVE' || sess.fencedAt !== null || sess.expiresAt <= state.clockMs) {
      return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
    }

    const issueChild = (recovered: boolean, parent: MemRefreshToken): Record<string, unknown> => {
      const childId = crypto.randomUUID();
      state.refreshTokens.set(childId, {
        id: childId,
        sessionId: sess.id,
        sessionFamilyId: sess.sessionFamilyId,
        userId: u.id,
        tokenHash: nextTokenHash,
        deviceId: sess.deviceId,
        requestIdHash: null,
        parentTokenId: parent.id,
        status: 'ACTIVE',
        rotatedAt: null,
        recoveryUsedAt: null,
        expiresAt: state.clockMs + ttlMs,
      });
      sess.sessionVersion += 1;
      sess.lastSeenAt = state.clockMs;
      const stu = [...state.students.values()].find((x) => x.authUserId === u.id);
      const proc = [...state.proctors.values()].find((x) => x.authUserId === u.id);
      return {
        ok: true,
        recovered,
        user_id: u.id,
        session_id: sess.id,
        session_version: sess.sessionVersion,
        auth_version: u.authVersion,
        account_env: u.accountEnv,
        role: r.role,
        linked_entity_id: r.linkedEntityId,
        display_name: stu?.nama ?? proc?.nama ?? r.linkedEntityId,
        credential_state: stu?.credentialState ?? proc?.credentialState ?? 'ACTIVE',
        must_change_password: r.mustChangePassword,
        is_teacher: proc?.isTeacher ?? false,
        is_proctor: proc?.isProctor ?? false,
        assigned_mapel: proc?.assignedMapel ?? [],
      };
    };

    if (rt.status === 'ACTIVE') {
      if (rt.expiresAt <= state.clockMs) {
        rt.status = 'EXPIRED';
        return { ok: false, code: 'REFRESH_TOKEN_EXPIRED' };
      }
      if (deviceId && deviceId !== rt.deviceId) {
        revokeFamily(rt.sessionFamilyId, 'DEVICE_MISMATCH_REPLAY');
        return { ok: false, code: 'REFRESH_TOKEN_REPLAY_DETECTED' };
      }
      rt.status = 'ROTATED';
      rt.rotatedAt = state.clockMs;
      rt.requestIdHash = reqIdHash;
      return issueChild(false, rt);
    }

    if (rt.status === 'ROTATED') {
      const child = [...state.refreshTokens.values()].find((c) => c.parentTokenId === rt!.id);
      const eligibleRecovery =
        deviceId !== null &&
        reqIdHash !== null &&
        rt.requestIdHash !== null &&
        rt.requestIdHash === reqIdHash &&
        deviceId === rt.deviceId &&
        rt.rotatedAt !== null &&
        state.clockMs - rt.rotatedAt <= recWindowMs &&
        rt.recoveryUsedAt === null &&
        child !== undefined &&
        child.status === 'ACTIVE';

      if (eligibleRecovery && child) {
        rt.recoveryUsedAt = state.clockMs;
        child.status = 'REVOKED';
        return issueChild(true, rt);
      }

      revokeFamily(rt.sessionFamilyId, 'REFRESH_TOKEN_REPLAY_DETECTED');
      return { ok: false, code: 'REFRESH_TOKEN_REPLAY_DETECTED' };
    }

    return { ok: false, code: 'REFRESH_TOKEN_REVOKED' };
  }

  function execVerifyAndCredentials(action: string, payload: Record<string, unknown>): Record<string, unknown> {
    if (action === 'VALIDATE_SESSION') {
      const uid = String(payload.user_id);
      const sid = String(payload.session_id);
      const av = Number(payload.auth_version);
      const sv = Number(payload.session_version);
      const s = state.sessions.get(sid);
      const u = state.users.get(uid);
      const r = state.roles.get(uid);
      if (!s || !u || !r || !r.active || u.disabledAt !== null || s.userId !== uid) {
        return { valid: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (s.status !== 'ACTIVE' || s.fencedAt !== null || s.expiresAt <= state.clockMs) {
        return { valid: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (u.authVersion !== av || s.sessionVersion !== sv) {
        return { valid: false, code: 'SESSION_VERSION_STALE' };
      }
      const stu = [...state.students.values()].find((x) => x.authUserId === uid);
      const proc = [...state.proctors.values()].find((x) => x.authUserId === uid);
      if (stu && (stu.status !== 'AKTIF' || stu.credentialState === 'LOCKED')) {
        return { valid: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (proc && (proc.status !== 'AKTIF' || proc.credentialState === 'LOCKED')) {
        return { valid: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      return {
        valid: true,
        user_id: uid,
        session_id: sid,
        role: r.role,
        linked_entity_id: r.linkedEntityId,
        display_name: stu?.nama ?? proc?.nama ?? r.linkedEntityId,
        must_change_password: r.mustChangePassword,
        credential_state: stu?.credentialState ?? proc?.credentialState ?? 'ACTIVE',
        is_teacher: proc?.isTeacher ?? false,
        is_proctor: proc?.isProctor ?? false,
        assigned_mapel: proc?.assignedMapel ?? [],
        account_env: u.accountEnv,
        auth_version: u.authVersion,
        session_version: s.sessionVersion,
        last_reauth_at: s.lastReauthAt ? new Date(s.lastReauthAt).toISOString() : null,
        device_id: s.deviceId,
        client_type: s.clientType,
      };
    }

    if (action === 'BOOTSTRAP_FIRST_ADMIN') {
      const hasAdmin = [...state.roles.values()].some((r) => r.role === 'ADMIN' && r.active);
      if (hasAdmin) return { ok: false, code: 'BOOTSTRAP_ALREADY_COMPLETED' };
      const uid = crypto.randomUUID();
      state.users.set(uid, {
        id: uid,
        email: String(payload.email).toLowerCase(),
        passwordHash: String(payload.password_hash),
        passwordAlgo: 'argon2id',
        authVersion: 1,
        accountEnv: 'OFFICIAL',
        disabledAt: null,
      });
      state.roles.set(uid, {
        userId: uid,
        role: 'ADMIN',
        linkedEntityId: String(payload.entity_id ?? 'ADM-01'),
        active: true,
        mustChangePassword: false,
      });
      return { ok: true, user_id: uid, role: 'ADMIN', linked_entity_id: String(payload.entity_id ?? 'ADM-01') };
    }

    if (action === 'ADMIN_PROVISION') {
      const callerUid = String(payload.caller_user_id);
      const callerSid = String(payload.caller_session_id);
      const callerSess = state.sessions.get(callerSid);
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN') {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const idem = claimSyncOrError('ADMIN_PROVISION', payload);
      if (idem.earlyResult) return idem.earlyResult;
      const role = String(payload.role) as ApprovedAppRole;
      const entityId = String(payload.entity_id);
      const email = String(payload.email).toLowerCase();
      const uid = crypto.randomUUID();
      const mustChg = payload.must_change_password === undefined ? role !== 'ADMIN' : Boolean(payload.must_change_password);
      state.users.set(uid, {
        id: uid,
        email,
        passwordHash: String(payload.password_hash),
        passwordAlgo: 'argon2id',
        authVersion: 1,
        accountEnv: 'OFFICIAL',
        disabledAt: null,
      });
      state.roles.set(uid, {
        userId: uid,
        role,
        linkedEntityId: entityId,
        active: true,
        mustChangePassword: mustChg,
      });
      if (role === 'SISWA') {
        state.students.set(entityId, {
          idSiswa: entityId,
          authUserId: uid,
          nis: typeof payload.nis === 'string' ? payload.nis : entityId,
          nama: String(payload.nama),
          kelas: String(payload.kelas ?? 'XII-A'),
          username: String(payload.username),
          status: 'AKTIF',
          credentialState: payload.mark_pin_printed ? 'PIN_PRINTED' : 'PROVISIONED',
          stableRuangId: 'RUANG-01',
          stablePhysicalRoomId: 'PR-01',
        });
      } else if (role === 'GURU' || role === 'PENGAWAS') {
        state.proctors.set(entityId, {
          idPengawas: entityId,
          authUserId: uid,
          nama: String(payload.nama),
          username: String(payload.username),
          status: 'AKTIF',
          credentialState: payload.mark_pin_printed ? 'PIN_PRINTED' : 'PROVISIONED',
          isTeacher: payload.is_teacher === undefined ? role === 'GURU' : Boolean(payload.is_teacher),
          isProctor: payload.is_proctor === undefined ? role === 'PENGAWAS' : Boolean(payload.is_proctor),
          assignedMapel: Array.isArray(payload.assigned_mapel) ? (payload.assigned_mapel as string[]) : [],
          staffNip: typeof payload.staff_nip === 'string' ? payload.staff_nip : null,
        });
      }
      const out = {
        ok: true,
        provisioned: true,
        user_id: uid,
        role,
        linked_entity_id: entityId,
        username: String(payload.username),
        credential_state: role === 'ADMIN' ? 'ACTIVE' : 'PROVISIONED',
        must_change_password: mustChg,
      };
      completeIdempotency(idem.entry, 200, out);
      return { ...out, idempotent_replay: false };
    }

    if (action === 'ADMIN_RESET_CREDENTIAL') {
      const role = String(payload.target_role);
      const entityId = String(payload.entity_id);
      const callerUid = String(payload.caller_user_id);
      const callerSess = state.sessions.get(String(payload.caller_session_id));
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN') {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const reauthOk =
        Boolean(payload.reauth_verified_by_server) ||
        (callerSess.lastReauthAt !== null && state.clockMs - callerSess.lastReauthAt <= 300_000);
      if (!reauthOk) return { ok: false, code: 'REAUTH_REQUIRED' };

      const idem = claimSyncOrError('ADMIN_RESET_CREDENTIAL', payload);
      if (idem.earlyResult) return idem.earlyResult;

      const targetRole =
        [...state.roles.values()].find((r) => r.linkedEntityId === entityId && r.role === role) ??
        [...state.roles.values()].find((r) => r.linkedEntityId === entityId);
      if (!targetRole) {
        abortIdempotency(idem.entry);
        return { ok: false, code: 'TARGET_ACCOUNT_NOT_FOUND' };
      }
      const u = state.users.get(targetRole.userId)!;
      u.passwordHash = String(payload.password_hash);
      u.passwordAlgo = 'argon2id';
      revokeUserSessions(u.id, 'CREDENTIAL_RESET_BY_ADMIN');
      releasePendingTransfersForUser(u.id);
      const out = {
        reset: true,
        user_id: u.id,
        role: targetRole.role,
        linked_entity_id: entityId,
        credential_state: targetRole.role === 'ADMIN' ? 'ACTIVE' : 'PROVISIONED',
        must_change_password: true,
        auth_version: u.authVersion,
      };
      completeIdempotency(idem.entry, 200, out);
      return { ok: true, ...out, entity_id: entityId, idempotent_replay: false };
    }

    if (action === 'CHANGE_OWN_PASSWORD') {
      const uid = String(payload.user_id);
      const sid = String(payload.session_id);
      state.toctouHooks?.onBeforeChangePassword?.(uid);
      const u = state.users.get(uid);
      const r = state.roles.get(uid);
      const s = state.sessions.get(sid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!s || s.userId !== uid || s.status !== 'ACTIVE' || s.fencedAt !== null) return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      if (!u || !r || !r.active || u.disabledAt !== null) return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      if (expectedAuthVer === null || u.authVersion !== expectedAuthVer) return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      u.passwordHash = String(payload.password_hash);
      u.passwordAlgo = 'argon2id';
      u.authVersion += 1;
      r.mustChangePassword = false;
      s.sessionVersion += 1;
      for (const t of state.refreshTokens.values()) {
        if (t.sessionId === s.id && (t.status === 'ACTIVE' || t.status === 'ROTATED')) t.status = 'REVOKED';
      }
      const nextId = crypto.randomUUID();
      state.refreshTokens.set(nextId, {
        id: nextId,
        sessionId: s.id,
        sessionFamilyId: s.sessionFamilyId,
        userId: u.id,
        tokenHash: String(payload.next_refresh_token_hash),
        deviceId: s.deviceId,
        requestIdHash: null,
        parentTokenId: null,
        status: 'ACTIVE',
        rotatedAt: null,
        recoveryUsedAt: null,
        expiresAt: state.clockMs + 43_200_000,
      });
      const stu = [...state.students.values()].find((x) => x.authUserId === uid);
      const proc = [...state.proctors.values()].find((x) => x.authUserId === uid);
      if (stu) stu.credentialState = 'ACTIVE';
      if (proc) proc.credentialState = 'ACTIVE';
      return {
        ok: true,
        user_id: uid,
        session_id: sid,
        session_version: s.sessionVersion,
        auth_version: u.authVersion,
        account_env: u.accountEnv,
        role: r.role,
        linked_entity_id: r.linkedEntityId,
        display_name: stu?.nama ?? proc?.nama ?? r.linkedEntityId,
        is_teacher: proc?.isTeacher ?? false,
        is_proctor: proc?.isProctor ?? false,
        assigned_mapel: proc?.assignedMapel ?? [],
      };
    }

    if (action === 'SET_ACCOUNT_STATUS') {
      const callerUid = String(payload.caller_user_id);
      const callerSess = state.sessions.get(String(payload.caller_session_id));
      const callerUser = state.users.get(callerUid);
      const callerRole = state.roles.get(callerUid);
      const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
      if (!callerSess || callerSess.status !== 'ACTIVE' || callerSess.fencedAt !== null) {
        return { ok: false, code: 'SESSION_FENCED_OR_REVOKED' };
      }
      if (!callerUser || callerUser.disabledAt !== null || !callerRole?.active) {
        return { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
      }
      if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
        return { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
      }
      if (callerRole.role !== 'ADMIN') {
        return { ok: false, code: 'FORBIDDEN' };
      }
      const idem = claimSyncOrError('SET_ACCOUNT_STATUS', payload);
      if (idem.earlyResult) return idem.earlyResult;

      const targetUid = String(payload.target_user_id);
      const active = Boolean(payload.active);
      const u = state.users.get(targetUid);
      const r = state.roles.get(targetUid);
      if (!u || !r) {
        abortIdempotency(idem.entry);
        return { ok: false, code: 'TARGET_ACCOUNT_NOT_FOUND' };
      }
      u.disabledAt = active ? null : state.clockMs;
      r.active = active;
      if (!active) {
        revokeUserSessions(targetUid, 'ACCOUNT_DEACTIVATED');
        releasePendingTransfersForUser(targetUid);
        if (r.role === 'ADMIN') {
          state.revocationEvents.push({ targetUserId: targetUid, eventType: 'ADMIN_DEACTIVATED', authVersion: u.authVersion });
        }
      }
      const out = { ok: true, updated: true, user_id: targetUid, active, auth_version: u.authVersion };
      completeIdempotency(idem.entry, 200, out);
      return { ...out, idempotent_replay: false };
    }

    return { ok: false, code: 'UNSUPPORTED_ACTION' };
  }

  return {
    async connect(): Promise<AuthPoolClient> {
      let currentClaimUid: string | null = null;
      let txPendingIdem: MemIdempotencyEntry | null = null;
      return {
        async query(queryTextOrConfig, values) {
          const queryValues: readonly unknown[] = values ?? [];
          const sql = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
          const trimSql = sql.trim();

          if (trimSql === 'ROLLBACK') {
            abortIdempotency(txPendingIdem);
            txPendingIdem = null;
            return { rows: [], command: 'ROLLBACK', rowCount: 0, oid: 0, fields: [] } as never;
          }

          if (trimSql === 'BEGIN' || trimSql === 'COMMIT' || trimSql === 'RESET ROLE' || trimSql.startsWith('SET LOCAL') || trimSql === 'DISCARD ALL' || trimSql.startsWith('RESET ALL;')) {
            if (trimSql === 'COMMIT') txPendingIdem = null;
            return { rows: [], command: trimSql.split(' ')[0] ?? 'OK', rowCount: 0, oid: 0, fields: [] } as never;
          }

          if (sql.includes("set_config('request.jwt.claims'")) {
            const claims = JSON.parse(String(queryValues[0] ?? '{}')) as { sub?: string };
            currentClaimUid = claims.sub ?? null;
            return { rows: [], command: 'SELECT', rowCount: 1, oid: 0, fields: [] } as never;
          }

          if (sql.includes('auth.rpc_internal_login_prepare')) {
            return withLock(() => {
              const m = sql.match(/rpc_internal_login_prepare\('([A-Z_]+)'/);
              return {
                rows: [{ result: execLoginPrepare(m ? m[1]! : 'PREPARE', [...queryValues]) }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              };
            }) as never;
          }

          if (sql.includes('auth.rpc_internal_session_lifecycle')) {
            const m = sql.match(/rpc_internal_session_lifecycle\('([A-Z_]+)'/);
            const action = m ? m[1]! : '';
            const payload = JSON.parse(String(queryValues[0] ?? '{}')) as Record<string, unknown>;

            if (action === 'BEGIN_IDEMPOTENT_TX') {
              while (true) {
                let waitTarget: Promise<void> | null = null;
                let txResult: Record<string, unknown> | null = null;
                await withLock(() => {
                  const { actorUid, actorSid, idemKeyHash, fpHash } = extractIdemFields(payload);
                  if (actorUid) {
                    state.toctouHooks?.onBeforeSensitiveTx?.(actorUid);
                    const callerUser = state.users.get(actorUid);
                    const expectedAuthVer = typeof payload.expected_auth_version === 'number' ? payload.expected_auth_version : null;
                    if (!callerUser || callerUser.disabledAt !== null) {
                      txResult = { ok: false, code: 'ACCOUNT_DISABLED_OR_LOCKED' };
                      return;
                    }
                    if (expectedAuthVer === null || callerUser.authVersion !== expectedAuthVer) {
                      txResult = { ok: false, code: 'STALE_CREDENTIAL_VERIFICATION' };
                      return;
                    }
                  }
                  const res = tryClaimIdempotency(String(payload.action_name ?? ''), actorUid, actorSid, idemKeyHash, fpHash);
                  if (res.outcome === 'WAIT') {
                    waitTarget = res.waiter;
                  } else if (res.outcome === 'CONFLICT') {
                    txResult = { ok: false, code: res.code };
                  } else if (res.outcome === 'REPLAY') {
                    txResult = { ok: true, replay: true, response_status: 200, response_body: res.responseBody };
                  } else if (res.outcome === 'CLAIMED') {
                    txPendingIdem = res.entry;
                    txResult = { ok: true, replay: false, claimed: true };
                  } else {
                    txResult = { ok: true, replay: false };
                  }
                });
                if (waitTarget) {
                  await waitTarget;
                  continue;
                }
                return { rows: [{ result: txResult }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] } as never;
              }
            }

            if (action === 'FINALIZE_IDEMPOTENCY') {
              return withLock(() => {
                const status = Number(payload.response_status ?? 200);
                const body = (payload.response_body ?? {}) as Record<string, unknown>;
                const { actorUid, actorSid, idemKeyHash, fpHash } = extractIdemFields(payload);
                const verify = {
                  actorUid,
                  actorSid,
                  actionName: String(payload.action_name ?? ''),
                  fpHash,
                };
                if (txPendingIdem) {
                  completeIdempotency(txPendingIdem, status, body, verify);
                  txPendingIdem = null;
                } else if (idemKeyHash) {
                  const existing = state.idempotency.get(idemKeyHash);
                  if (!existing) throw new Error('IDEMPOTENCY_FINALIZE_NOT_FOUND');
                  completeIdempotency(existing, status, body, verify);
                }
                return { rows: [{ result: { ok: true, finalized: true } }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] };
              }) as never;
            }

            return withLock(() => {
              return { rows: [{ result: execSessionLifecycle(action, payload) }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] };
            }) as never;
          }

          if (sql.includes('auth.rpc_internal_refresh_rotate')) {
            return withLock(() => ({
              rows: [{ result: execRefreshRotate([...queryValues]) }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            })) as never;
          }

          if (sql.includes('auth.rpc_internal_verify_session_and_credentials')) {
            return withLock(() => {
              const m = sql.match(/rpc_internal_verify_session_and_credentials\('([A-Z_]+)'/);
              const action = m ? m[1]! : '';
              const payload = JSON.parse(String(queryValues[0] ?? '{}')) as Record<string, unknown>;
              return { rows: [{ result: execVerifyAndCredentials(action, payload) }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] };
            }) as never;
          }

          if (sql.includes('public.rpc_get_my_auth_context')) {
            const uid = currentClaimUid ?? '';
            const r = state.roles.get(uid);
            const u = state.users.get(uid);
            const stu = [...state.students.values()].find((x) => x.authUserId === uid);
            const proc = [...state.proctors.values()].find((x) => x.authUserId === uid);
            return {
              rows: [
                {
                  ctx: {
                    user_id: uid,
                    role: r?.role ?? null,
                    linked_entity_id: r?.linkedEntityId ?? null,
                    display_name: stu?.nama ?? proc?.nama ?? r?.linkedEntityId ?? null,
                    must_change_password: r?.mustChangePassword ?? false,
                    credential_state: stu?.credentialState ?? proc?.credentialState ?? 'ACTIVE',
                    is_teacher: proc?.isTeacher ?? false,
                    is_proctor: proc?.isProctor ?? false,
                    assigned_mapel: proc?.assignedMapel ?? [],
                    account_status: r?.active ? 'AKTIF' : 'NONAKTIF',
                    account_env: u?.accountEnv ?? 'OFFICIAL',
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('FROM public.students')) {
            const rows = [...state.students.values()].map((s) => ({
              id_siswa: s.idSiswa,
              nis: s.nis,
              nama: s.nama,
              kelas: s.kelas,
              username: s.username,
              status: s.status,
              credential_state: s.credentialState,
              initial_pin_printed_at: null,
              stable_ruang_id: s.stableRuangId,
              stable_physical_room_id: s.stablePhysicalRoomId,
              created_at: new Date(state.clockMs).toISOString(),
              updated_at: new Date(state.clockMs).toISOString(),
              password_hash: 'SHOULD_NEVER_BE_PROJECTED',
            }));
            return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] } as never;
          }

          if (sql.includes('FROM public.proctors')) {
            const rows = [...state.proctors.values()].map((p) => ({
              id_pengawas: p.idPengawas,
              nama: p.nama,
              username: p.username,
              status: p.status,
              credential_state: p.credentialState,
              is_teacher: p.isTeacher,
              is_proctor: p.isProctor,
              assigned_mapel: p.assignedMapel,
              staff_nip: p.staffNip,
              identity_status: 'VERIFIED',
              initial_pin_printed_at: null,
              created_at: new Date(state.clockMs).toISOString(),
              updated_at: new Date(state.clockMs).toISOString(),
            }));
            return { rows, command: 'SELECT', rowCount: rows.length, oid: 0, fields: [] } as never;
          }

          if (sql.includes('public.rpc_admin_set_staff_capabilities')) {
            return withLock(() => {
              const idPengawas = String(queryValues[0] ?? '');
              const isTeacher = Boolean(queryValues[1]);
              const isProctor = Boolean(queryValues[2]);
              const assignedMapel = Array.isArray(queryValues[3]) ? (queryValues[3] as string[]) : [];
              const proc = state.proctors.get(idPengawas);
              if (!proc) {
                throw new Error(`STAFF_NOT_FOUND:${idPengawas}`);
              }
              proc.isTeacher = isTeacher;
              proc.isProctor = isProctor;
              proc.assignedMapel = assignedMapel;
              state.auditLogs.push({ eventType: 'SET_STAFF_CAPABILITIES', userId: proc.authUserId });
              const roleRow = state.roles.get(proc.authUserId);
              return {
                rows: [
                  {
                    res: {
                      updated: true,
                      id_pengawas: proc.idPengawas,
                      auth_user_id: proc.authUserId,
                      is_teacher: proc.isTeacher,
                      is_proctor: proc.isProctor,
                      assigned_mapel: proc.assignedMapel,
                      active_role: roleRow?.role ?? 'GURU',
                    },
                  },
                ],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              };
            }) as never;
          }

          if (sql.includes('public.rpc_resolve_student_session_token')) {
            const out = state.resolveStudentTokenBehavior
              ? state.resolveStudentTokenBehavior(String(queryValues[0] ?? ''))
              : { ok: true, entry_verified: true };
            return { rows: [{ res: out }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] } as never;
          }

          return { rows: [], command: 'SELECT', rowCount: 0, oid: 0, fields: [] } as never;
        },
        release() {
          abortIdempotency(txPendingIdem);
          txPendingIdem = null;
        },
        on() {
          return this;
        },
        off() {
          return this;
        },
      };
    },
  };
}

function createTestConfig(overrides?: { trustProxyHops?: number }): ServerConfig {
  const randomJwtKey = crypto.randomBytes(32).toString('base64url');
  const randomCookieKey = crypto.randomBytes(32).toString('base64url');
  const randomBootstrapKey = `boot-${crypto.randomBytes(16).toString('hex')}`;
  return validateEnv({
    NODE_ENV: 'test',
    MAS_SERVER_HOST: '127.0.0.1',
    MAS_SERVER_PORT: '3100',
    MAS_PUBLIC_ORIGIN: 'http://127.0.0.1:3100',
    MAS_TRUST_PROXY_HOPS: String(overrides?.trustProxyHops ?? 0),
    MAS_DB_HOST: '127.0.0.1',
    MAS_DB_PORT: '55432',
    MAS_DB_NAME: 'mas_v4_sl2_test',
    MAS_DB_RUNTIME_USER: 'mas_app_runtime',
    MAS_DB_RUNTIME_PASSWORD: 'runtime-unit-test-only-password',
    MAS_JWT_SECRET: randomJwtKey,
    MAS_COOKIE_SECRET: randomCookieKey,
    MAS_BOOTSTRAP_SECRET: randomBootstrapKey,
    MAS_ACCESS_TOKEN_TTL_SECONDS: '900',
    MAS_REFRESH_TOKEN_TTL_SECONDS: '43200',
    MAS_REAUTH_WINDOW_SECONDS: '300',
    MAS_PASSWORD_MAX_CONCURRENCY: '4',
    MAS_MIN_AUTH_RESPONSE_MS: '0',
  });
}

async function seedFixtureUsers(state: MemState): Promise<{
  adminUid: string;
  guruUid: string;
  proctorUid: string;
  dualStaffUid: string;
  student1Uid: string;
  student2Uid: string;
  simStudentUid: string;
}> {
  const adminHash = await hashPasswordArgon2id('AdminMlati2026');
  const staffHash = await hashPasswordArgon2id('GuruMlati2026');
  const stuHash = await hashPasswordArgon2id('Siswa1234');

  const adminUid = crypto.randomUUID();
  const guruUid = crypto.randomUUID();
  const proctorUid = crypto.randomUUID();
  const dualStaffUid = crypto.randomUUID();
  const student1Uid = crypto.randomUUID();
  const student2Uid = crypto.randomUUID();
  const simStudentUid = crypto.randomUUID();

  state.users.set(adminUid, { id: adminUid, email: 'admin@sman1mlati.sch.id', passwordHash: adminHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(adminUid, { userId: adminUid, role: 'ADMIN', linkedEntityId: 'ADM-01', active: true, mustChangePassword: false });

  state.users.set(guruUid, { id: guruUid, email: 'guru01@sman1mlati.sch.id', passwordHash: staffHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(guruUid, { userId: guruUid, role: 'GURU', linkedEntityId: 'G-01', active: true, mustChangePassword: false });
  state.proctors.set('G-01', { idPengawas: 'G-01', authUserId: guruUid, nama: 'Ibu Guru', username: 'guru01', status: 'AKTIF', credentialState: 'ACTIVE', isTeacher: true, isProctor: false, assignedMapel: ['MTK-12'], staffNip: '19850101' });

  state.users.set(proctorUid, { id: proctorUid, email: 'pengawas01@sman1mlati.sch.id', passwordHash: staffHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(proctorUid, { userId: proctorUid, role: 'PENGAWAS', linkedEntityId: 'P-01', active: true, mustChangePassword: false });
  state.proctors.set('P-01', { idPengawas: 'P-01', authUserId: proctorUid, nama: 'Pengawas R1', username: 'pengawas01', status: 'AKTIF', credentialState: 'ACTIVE', isTeacher: false, isProctor: true, assignedMapel: [], staffNip: null });
  state.proctorRooms.set(proctorUid, new Set(['PR-01', 'RUANG-01', 'RUANG-02']));

  state.users.set(dualStaffUid, { id: dualStaffUid, email: 'dual01@sman1mlati.sch.id', passwordHash: staffHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(dualStaffUid, { userId: dualStaffUid, role: 'GURU', linkedEntityId: 'GP-01', active: true, mustChangePassword: false });
  state.proctors.set('GP-01', { idPengawas: 'GP-01', authUserId: dualStaffUid, nama: 'Guru Pengawas', username: 'dual01', status: 'AKTIF', credentialState: 'ACTIVE', isTeacher: true, isProctor: true, assignedMapel: ['BIO-12'], staffNip: '19900202' });

  state.users.set(student1Uid, { id: student1Uid, email: 's001@siswa.sman1mlati.sch.id', passwordHash: stuHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(student1Uid, { userId: student1Uid, role: 'SISWA', linkedEntityId: 'S-001', active: true, mustChangePassword: true });
  state.students.set('S-001', { idSiswa: 'S-001', authUserId: student1Uid, nis: '2026001', nama: 'Siswa Pertama', kelas: 'XII-A', username: 'siswa001', status: 'AKTIF', credentialState: 'PIN_PRINTED', stableRuangId: 'RUANG-01', stablePhysicalRoomId: 'PR-01' });

  state.users.set(student2Uid, { id: student2Uid, email: 's002@siswa.sman1mlati.sch.id', passwordHash: stuHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
  state.roles.set(student2Uid, { userId: student2Uid, role: 'SISWA', linkedEntityId: 'S-002', active: true, mustChangePassword: false });
  state.students.set('S-002', { idSiswa: 'S-002', authUserId: student2Uid, nis: '2026002', nama: 'Siswa Kedua', kelas: 'XII-B', username: 'siswa002', status: 'AKTIF', credentialState: 'ACTIVE', stableRuangId: 'RUANG-09', stablePhysicalRoomId: 'PR-05' });

  state.users.set(simStudentUid, { id: simStudentUid, email: 'sim001@sim.sman1mlati.sch.id', passwordHash: stuHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'SIMULATION', disabledAt: null });
  state.roles.set(simStudentUid, { userId: simStudentUid, role: 'SISWA', linkedEntityId: 'SIM-001', active: true, mustChangePassword: false });
  state.students.set('SIM-001', { idSiswa: 'SIM-001', authUserId: simStudentUid, nis: '9990001', nama: 'Siswa Simulasi', kelas: 'SIM', username: 'simsiswa01', status: 'AKTIF', credentialState: 'ACTIVE', stableRuangId: 'RUANG-SIM', stablePhysicalRoomId: 'PR-SIM' });

  return { adminUid, guruUid, proctorUid, dualStaffUid, student1Uid, student2Uid, simStudentUid };
}

describe('SL3 Authentication, RBAC, CF-02..CF-04, Global SAS & Security Unit Suite', () => {
  let state: MemState;
  let config: ServerConfig;
  let pool: AuthDbPool;
  let app: FastifyInstance;

  beforeEach(() => {
    state = createMemState();
    config = createTestConfig();
    pool = createTransactionalMockPool(state);
    const service = createAuthService({
      config,
      pool,
      nowFn: () => state.clockMs,
    });
    app = buildApp({
      config,
      pool,
      authService: service,
      readinessProbe: async () => ({ ready: true }),
      logger: false,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('Gate 1 & 2: fail-closed bootstrap first admin, single-use guard, Argon2id/scrypt verification & uniform anti-enumeration', async () => {
    const pubCfg = await app.inject({ method: 'GET', url: '/api/auth/public-config' });
    expect(pubCfg.statusCode).toBe(200);
    expect(pubCfg.json()).toMatchObject({ disableSignup: true, passwordMinLength: 8, requireNumber: true,
      singleActiveSession: false, multiSessionRoles: ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'],
      capabilities: { examExecutionOwnership: true }, authMode: 'STANDALONE_SL3' });
    expect(JSON.stringify(pubCfg.json())).not.toContain(config.auth.jwtSecret);

    // Wrong bootstrap secret rejected
    const badBoot = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/bootstrap-first-admin',
      headers: { 'x-bootstrap-secret': 'wrong-secret' },
      payload: { email: 'rootadm@sman1mlati.sch.id', password: 'AdminPass123', nama: 'Admin Utama' },
    });
    expect(badBoot.statusCode).toBe(403);

    // Valid first bootstrap succeeds, second call rejected (single use)
    const okBoot = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/bootstrap-first-admin',
      headers: { 'x-bootstrap-secret': config.auth.bootstrapSecret },
      payload: { email: 'rootadm@sman1mlati.sch.id', password: 'AdminPass123', nama: 'Admin Utama' },
    });
    expect(okBoot.statusCode).toBe(200);

    const replayBoot = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/bootstrap-first-admin',
      headers: { 'x-bootstrap-secret': config.auth.bootstrapSecret },
      payload: { email: 'rootadm2@sman1mlati.sch.id', password: 'AdminPass123', nama: 'Admin Kedua' },
    });
    expect(replayBoot.statusCode).toBe(403);
    expect(replayBoot.json().error).toBe('BOOTSTRAP_ALREADY_COMPLETED');

    // Verify scrypt legacy PHC hash compatibility alongside native Argon2id
    const saltBuf = crypto.randomBytes(16);
    const derivedBuf = crypto.scryptSync('LegacyScrypt9', saltBuf, 32, { N: 16384, r: 8, p: 1 });
    const scryptPhc = ['$scrypt$v=1$N=16384,r=8,p=1', saltBuf.toString('base64').replace(/=+$/, ''), derivedBuf.toString('base64').replace(/=+$/, '')].join('$');
    expect(await verifyPasswordHash('LegacyScrypt9', scryptPhc)).toBe(true);
    expect(await verifyPasswordHash('WrongPass9', scryptPhc)).toBe(false);

    // Uniform anti-enumeration across unknown identifier vs wrong password vs disabled account
    await seedFixtureUsers(state);
    const badIdent = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'tidak_ada_user', password: 'RandomPassword9', role_hint: 'SISWA' },
    });
    const badPass = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'siswa001', password: 'WrongPassword9', role_hint: 'SISWA' },
    });
    const wrongRole = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'siswa001', password: 'Siswa1234', role_hint: 'ADMIN' },
    });

    expect(badIdent.statusCode).toBe(401);
    expect(badPass.statusCode).toBe(401);
    expect(wrongRole.statusCode).toBe(401);
    expect(badIdent.json().message).toBe(badPass.json().message);
    expect(badPass.json().message).toBe(wrongRole.json().message);
  });

  it('Gate 3 & 4: must_change_password gate, change_own_password rotation & Global Single Active Session across clients + concurrency race', async () => {
    await seedFixtureUsers(state);

    // Student with must_change_password=true logs in cleanly
    const sLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'siswa001', password: 'Siswa1234', role_hint: 'SISWA', client_type: 'ANDROID_APP', device_id: 'tab-01' },
    });
    expect(sLogin.statusCode).toBe(200);
    const sBody = sLogin.json();
    expect(sBody.masProfile.must_change_password).toBe(true);
    const oldAccess = sBody.accessToken as string;

    // Operational active-only route blocked while must_change_password=true
    const blockedDir = await app.inject({
      method: 'GET',
      url: '/api/auth/accounts/directory?kind=students',
      headers: { authorization: `Bearer ${oldAccess}` },
    });
    expect(blockedDir.statusCode).toBe(403);
    expect(blockedDir.json().error).toBe('PASSWORD_CHANGE_REQUIRED');

    // Wrong current_password rejected with INVALID_CURRENT_PASSWORD
    const wrongChg = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${oldAccess}` },
      payload: { current_password: 'WrongOld99', new_password: 'SiswaBaru2026' },
    });
    expect(wrongChg.statusCode).toBe(401);
    expect(wrongChg.json().error).toBe('INVALID_CURRENT_PASSWORD');

    // Valid password change clears flag, rotates refresh token, and fences old JWT
    const okChg = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${oldAccess}` },
      payload: { current_password: 'Siswa1234', new_password: 'SiswaBaru2026' },
    });
    expect(okChg.statusCode).toBe(200);
    expect(okChg.json().password_changed).toBe(true);
    expect(okChg.json().masProfile.must_change_password).toBe(false);

    // Old JWT is fenced immediately!
    const oldMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${oldAccess}` },
    });
    expect(oldMe.statusCode).toBe(401);

    // Global SAS: second login on another browser/device MUST return 409 ACTIVE_SESSION_EXISTS (NO silent eviction)
    const secondLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'siswa001', password: 'SiswaBaru2026', role_hint: 'SISWA', client_type: 'WEB_BROWSER', device_id: 'laptop-99' },
    });
    expect(secondLogin.statusCode).toBe(409);
    expect(secondLogin.json().error).toBe('ACTIVE_SESSION_EXISTS');
    expect(secondLogin.json().requiresSupervisedTransfer).toBe(true);

    // Concurrent Promise.all login race for dualStaff -> only 1 succeeds, others return 409
    const race = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: {
            identifier: 'dual01',
            password: 'GuruMlati2026',
            role_hint: 'GURU',
            client_type: idx % 2 === 0 ? 'WEB_BROWSER' : 'WINDOWS_APP',
            device_id: `staff-dev-${idx}`,
          },
        })
      )
    );
    const statuses = race.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409]);

    // Dual-role switch preserves SAME sessionId and bumps sessionVersion (old token fenced)
    const winBody = race.find((r) => r.statusCode === 200)!.json();
    const firstAccess = winBody.accessToken as string;
    const swRes = await app.inject({
      method: 'POST',
      url: '/api/auth/staff/switch-role',
      headers: { authorization: `Bearer ${firstAccess}` },
      payload: { target_role: 'PENGAWAS' },
    });
    expect(swRes.statusCode).toBe(200);
    expect(swRes.json().role).toBe('PENGAWAS');

    const oldSwCheck = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${firstAccess}` },
    });
    expect(oldSwCheck.statusCode).toBe(401);

    const newSwCheck = await app.inject({
      method: 'GET',
      url: '/api/auth/sessions/current',
      headers: { authorization: `Bearer ${swRes.json().accessToken}` },
    });
    expect(newSwCheck.statusCode).toBe(200);
    expect(newSwCheck.json().session.sessionId).toBe(winBody.session.sessionId);
  });

  it('Gate 5 & 6: CF-02 refresh rotation, hashed persistence, bounded 15s lost-response recovery & replay family revocation', async () => {
    await seedFixtureUsers(state);

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'siswa002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'dev-a1', client_type: 'PWA' },
    });
    expect(loginRes.statusCode).toBe(200);
    const rt1 = loginRes.json().refreshToken as string;
    const sid = loginRes.json().session.sessionId as string;

    // DB never stores plaintext refresh tokens
    for (const stored of state.refreshTokens.values()) {
      expect(stored.tokenHash).not.toBe(rt1);
      expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    }

    // 1. First refresh with request_id rotates rt1 -> rt2
    const reqId = 'retry-req-100';
    const ref1 = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refresh_token: rt1, device_id: 'dev-a1', refresh_request_id: reqId },
    });
    expect(ref1.statusCode).toBe(200);
    const rt2 = ref1.json().refreshToken as string;
    expect(rt2).not.toBe(rt1);

    // 2. Network dropped response -> bounded recovery within 15s with SAME (device_id, refresh_request_id) succeeds ONCE
    state.clockMs += 5_000;
    const recOk = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refresh_token: rt1, device_id: 'dev-a1', refresh_request_id: reqId },
    });
    expect(recOk.statusCode).toBe(200);
    expect(recOk.json().recovered).toBe(true);
    const rt3 = recOk.json().refreshToken as string;
    expect(rt3).not.toBe(rt2);

    // 3. Second recovery retry on rt1 (recovery_used_at already set!) MUST fail as replay & revoke session family
    const recReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refresh_token: rt1, device_id: 'dev-a1', refresh_request_id: reqId },
    });
    expect(recReplay.statusCode).toBe(401);
    expect(recReplay.json().error).toBe('REFRESH_TOKEN_REPLAY_DETECTED');
    expect(state.sessions.get(sid)?.status).toBe('REVOKED');

    // Resulting rt3 is ALSO revoked now
    const postRevoke = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refresh_token: rt3, device_id: 'dev-a1', refresh_request_id: 'other' },
    });
    expect(postRevoke.statusCode).toBe(401);
  });

  it('Gate 7 & 8: CF-03 immediate DB revocation & Supervised Transfer RBAC, reauth, confirmation & continuity contract', async () => {
    const ids = await seedFixtureUsers(state);

    // Admin + Proctor + Students login
    const admLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-pc' } })).json();
    const procLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'P-01', password: 'GuruMlati2026', role_hint: 'PENGAWAS', device_id: 'proc-tab' } })).json();
    const guruLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'G-01', password: 'GuruMlati2026', role_hint: 'GURU', device_id: 'guru-pc' } })).json();
    const s1Log = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'stu1-old' } })).json();
    const s2Log = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'stu2-old' } })).json();

    // Missing confirm_action rejected
    const noConfirm = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Perangkat macet', confirm_action: false, reauth_password: 'AdminMlati2026' },
    });
    expect(noConfirm.statusCode).toBe(400);
    expect(noConfirm.json().error).toBe('CONFIRMATION_REQUIRED');

    // Missing fresh reauth rejected (428)
    const noReauth = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Perangkat macet', confirm_action: true },
    });
    expect(noReauth.statusCode).toBe(428);
    expect(noReauth.json().error).toBe('REAUTH_REQUIRED');

    // Reauthenticate once
    const reauthOk = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { current_password: 'AdminMlati2026' },
    });
    expect(reauthOk.statusCode).toBe(200);

    for (const actor of [guruLog, procLog, s1Log]) {
      for (const url of ['/api/auth/sessions/transfer', '/api/auth/sessions/transfer/cancel', '/api/auth/sessions/exam-transfer']) {
        const denied = await app.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${actor.accessToken}` },
          payload: { target_user_id: ids.student1Uid, reason: 'Test', confirm_action: true },
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toBe('FORBIDDEN');
      }
    }

    // Proctor out-of-room student (S-002 in RUANG-09/PR-05) rejected
    const outScope = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${procLog.accessToken}` },
      payload: { target_user_id: ids.student2Uid, reason: 'Luar ruang', confirm_action: true },
    });
    expect(outScope.statusCode).toBe(403);
    expect(outScope.json().error).toBe('FORBIDDEN');

    // Proctor transferring a non-student (GURU) rejected
    const staffTarget = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${procLog.accessToken}` },
      payload: { target_user_id: ids.guruUid, reason: 'Staff target', confirm_action: true },
    });
    expect(staffTarget.statusCode).toBe(403);
    expect(staffTarget.json().error).toBe('FORBIDDEN');

    // Admin transfer of S-001 succeeds with Idempotency-Key deduplication
    const trOk = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'idem-tr-s1' },
      payload: { target_user_id: ids.student1Uid, reason: 'Baterai habis total', confirm_action: true },
    });
    expect(trOk.statusCode).toBe(200);
    const trBody = trOk.json();
    expect(typeof trBody.transferTicket).toBe('string');
    expect(trBody.answerContinuityContract).toEqual({
      oldDeviceLocalIndexedDb: 'PRESERVE_DO_NOT_WIPE',
      fencedSessionCanRegainAuthority: false,
      pendingAnswerReconcileContract: 'SL4_SL6_SCOPED_SUPERVISED_RECONCILE_ONLY',
      offlineDestroyedDeviceGuarantee: 'NOT_GUARANTEED_BY_SL3_ALONE',
    });

    // Duplicate AUTHORIZE_TRANSFER with same Idempotency-Key returns replay metadata WITHOUT re-issuing or persisting transferTicket
    const trReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'idem-tr-s1' },
      payload: { target_user_id: ids.student1Uid, reason: 'Baterai habis total', confirm_action: true },
    });
    expect(trReplay.statusCode).toBe(200);
    expect(trReplay.json().idempotentReplay).toBe(true);
    expect(trReplay.json().ticketNotReplayed).toBe(true);
    expect(trReplay.json().transferTicket).toBeUndefined();
    expect(trReplay.json().transferId).toBe(trBody.transferId);
    for (const entry of state.idempotency.values()) {
      expect(JSON.stringify(entry.responseBody)).not.toContain(String(trBody.transferTicket));
      expect(entry.responseBody).not.toHaveProperty('transferTicket');
    }

    // Old device s1 JWT & refresh token immediately fenced (cannot regain authority)
    const oldStuRes = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${s1Log.accessToken}` } });
    expect(oldStuRes.statusCode).toBe(401);

    // New device acquires session using transferTicket; ticket cannot be replayed
    const newDevLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'stu1-new', transfer_ticket: trBody.transferTicket },
    });
    expect(newDevLogin.statusCode).toBe(200);

    // Admin revoke + account deactivation + CF-03 immediate fencing on S-002
    const admRevoke = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/revoke',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student2Uid, reason: 'Pelanggaran tata tertib', confirm_action: true, reauth_password: 'AdminMlati2026' },
    });
    expect(admRevoke.statusCode).toBe(200);
    const s2AfterRevoke = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${s2Log.accessToken}` } });
    expect(s2AfterRevoke.statusCode).toBe(401);
  });

  it('Gate 9..16: UAR 4-role lockout, CF-04 column allowlists, compat bridge, SIMULATION isolation, CSRF, CGNAT, XFF spoofing & Argon2 semaphore', async () => {
    const ids = await seedFixtureUsers(state);
    const admLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-1' } })).json();
    const stu2Log = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'stu-2' } })).json();

    // UAR: Reject any 5th separate admin role
    for (const rogueRole of ['SUPER_ADMIN', 'SYSADMIN', 'SERVER_ADMIN', 'RECOVERY_ADMIN']) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/accounts/provision',
        headers: { authorization: `Bearer ${admLog.accessToken}` },
        payload: { role: rogueRole, entity_id: 'ROGUE-1', nama: 'Rogue', username: 'rogue1', initial_password: 'Password123', reauth_password: 'AdminMlati2026' },
      });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('UNSUPPORTED_ROLE');
    }

    // CF-04: Reject wildcard/sensitive select columns & unauthorized role directory
    const badWild = await app.inject({
      method: 'GET',
      url: '/api/auth/accounts/directory?kind=students&select=*',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
    });
    expect(badWild.statusCode).toBe(403);
    expect(badWild.json().error).toBe('WILDCARD_SELECT_FORBIDDEN');

    const badPassCol = await app.inject({
      method: 'GET',
      url: '/api/auth/accounts/directory?kind=students&select=id_siswa,password_hash',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
    });
    expect(badPassCol.statusCode).toBe(403);
    expect(badPassCol.json().error).toBe('FORBIDDEN_COLUMN');

    const stuProcDir = await app.inject({
      method: 'GET',
      url: '/api/auth/accounts/directory?kind=proctors',
      headers: { authorization: `Bearer ${stu2Log.accessToken}` },
    });
    expect(stuProcDir.statusCode).toBe(403);

    const okDir = await app.inject({
      method: 'GET',
      url: '/api/auth/accounts/directory?kind=students&select=id_siswa,nama',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
    });
    expect(okDir.statusCode).toBe(200);
    expect(okDir.json().records[0]).not.toHaveProperty('password_hash');

    // CF-04 Mass-assignment blocked on provision, while compat /functions/auth-resolve-login strips `action` cleanly
    const massAssign = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/provision',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { role: 'SISWA', entity_id: 'S-900', nama: 'Test', username: 'test900', initial_password: 'Password123', auth_version: 99, reauth_password: 'AdminMlati2026' },
    });
    expect(massAssign.statusCode).toBe(403);
    expect(massAssign.json().error).toBe('MASS_ASSIGNMENT_FORBIDDEN');

    const bridgeProv = await app.inject({
      method: 'POST',
      url: '/functions/auth-resolve-login',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'bridge-prov-1' },
      payload: { action: 'admin_provision', role: 'SISWA', entity_id: 'S-901', nama: 'Bridge Siswa', kelas: 'XII-C', username: 'bridge901', initial_password: 'Password123', reauth_password: 'AdminMlati2026' },
    });
    expect(bridgeProv.statusCode).toBe(200);
    expect(bridgeProv.json().provisioned).toBe(true);

    // SIMULATION account denied OFFICIAL operational routes (direct signed claim test via dynamic signAccessToken)
    const simToken = signAccessToken(
      { userId: ids.simStudentUid, sessionId: crypto.randomUUID(), sessionVersion: 1, authVersion: 1, appRole: 'SISWA', accountEnv: 'SIMULATION' },
      config.auth.jwtSecret,
      900,
      Math.floor(state.clockMs / 1000)
    );
    const simBlocked = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${simToken}` },
    });
    expect(simBlocked.statusCode).toBe(403);
    expect(simBlocked.json().error).toBe('ENV_SCOPE_MISMATCH');

    // CSRF protection when using cookie transport on mutating POST
    const csrfOriginFail = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: {
        authorization: `Bearer ${admLog.accessToken}`,
        origin: 'https://evil.attacker.invalid',
        cookie: 'mas_v4_csrf=csrf-tok-1',
        'x-csrf-token': 'csrf-tok-1',
      },
      payload: { current_password: 'AdminMlati2026' },
    });
    expect(csrfOriginFail.statusCode).toBe(403);
    expect(csrfOriginFail.json().error).toBe('CSRF_ORIGIN_MISMATCH');

    const csrfHeaderFail = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: {
        authorization: `Bearer ${admLog.accessToken}`,
        origin: 'http://127.0.0.1:3100',
        cookie: 'mas_v4_csrf=csrf-tok-1',
      },
      payload: { current_password: 'AdminMlati2026' },
    });
    expect(csrfHeaderFail.statusCode).toBe(403);
    expect(csrfHeaderFail.json().error).toBe('CSRF_TOKEN_MISSING');

    const csrfPass = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: {
        authorization: `Bearer ${admLog.accessToken}`,
        origin: 'http://127.0.0.1:3100',
        cookie: 'mas_v4_csrf=csrf-tok-1',
        'x-csrf-token': 'csrf-tok-1',
      },
      payload: { current_password: 'AdminMlati2026' },
    });
    expect(csrfPass.statusCode).toBe(200);

    // CGNAT isolation: locking one student does NOT lock another student from same IP, and spoofed XFF is ignored when trustProxyHops=0
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
        payload: { identifier: 'S-901', password: 'WrongPassword9', role_hint: 'SISWA', device_id: 'cgnat-dev-1' },
      });
      expect(r.statusCode).toBe(401);
    }
    const s901Locked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '203.0.113.88' },
      payload: { identifier: 'S-901', password: 'Password123', role_hint: 'SISWA', device_id: 'cgnat-dev-2' },
    });
    expect(s901Locked.statusCode).toBe(429);

    const peerOnSameIp = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 'cgnat-peer' },
    });
    expect(peerOnSameIp.statusCode).toBe(200);

    // 25 distinct students on a shared CGNAT IP all succeed without IP-bucket starvation
    const sharedHash = state.users.get(ids.student1Uid)!.passwordHash;
    for (let idx = 10; idx < 35; idx += 1) {
      const uid = crypto.randomUUID();
      const eid = `CGNAT-${idx}`;
      state.users.set(uid, { id: uid, email: `${eid.toLowerCase()}@siswa.local`, passwordHash: sharedHash, passwordAlgo: 'argon2id', authVersion: 1, accountEnv: 'OFFICIAL', disabledAt: null });
      state.roles.set(uid, { userId: uid, role: 'SISWA', linkedEntityId: eid, active: true, mustChangePassword: false });
      state.students.set(eid, { idSiswa: eid, authUserId: uid, nis: `990${idx}`, nama: eid, kelas: 'XII-A', username: eid.toLowerCase(), status: 'AKTIF', credentialState: 'ACTIVE', stableRuangId: 'RUANG-01', stablePhysicalRoomId: 'PR-01' });
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: eid, password: 'Siswa1234', role_hint: 'SISWA', device_id: `dev-${eid}` },
      });
      expect(res.statusCode).toBe(200);
    }

    // Trusted vs untrusted rate limiter bucket cap check (min clamp = 100)
    const rl = createBoundedRateLimiter({ maxEntries: 100, nowFn: () => state.clockMs });
    for (let i = 0; i < 120; i += 1) {
      rl.recordFailure([{ key: `k${i}`, maxFailures: 1, windowMs: 60_000, cooldownMs: 60_000 }]);
    }
    expect(rl.size()).toBeLessThanOrEqual(100);

    // Bounded Argon2id semaphore check (concurrency cap + backpressure 503)
    const lim = createPasswordConcurrencyLimiter(2, 1, 5_000);
    let activeNow = 0;
    let peakActive = 0;
    const hold = new Promise<void>((resolve) => setTimeout(resolve, 25));
    const ops = [
      lim.run(async () => { activeNow += 1; peakActive = Math.max(peakActive, activeNow); await hold; activeNow -= 1; return generateOpaqueToken(8); }),
      lim.run(async () => { activeNow += 1; peakActive = Math.max(peakActive, activeNow); await hold; activeNow -= 1; return generateOpaqueToken(8); }),
      lim.run(async () => { activeNow += 1; peakActive = Math.max(peakActive, activeNow); await hold; activeNow -= 1; return generateOpaqueToken(8); }),
    ];
    await expect(lim.run(async () => 'overflow')).rejects.toMatchObject({ code: 'AUTH_SERVICE_BUSY', statusCode: 503 });
    await Promise.all(ops);
    expect(peakActive).toBeLessThanOrEqual(2);
    expect(() => sha256Hex('ok')).not.toThrow();

    // Error constructor sanity check
    const err = new AuthServiceError('CUSTOM', 418, 'msg');
    expect(err.statusCode).toBe(418);
  });

  it('Gate 17 (F06): blocks un-ticketed login during pending/expired transfer, enforces supervised re-issue & cancel, and serializes concurrent ticket acquisition', async () => {
    const ids = await seedFixtureUsers(state);
    const admLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f06' } })).json();
    const procLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'P-01', password: 'GuruMlati2026', role_hint: 'PENGAWAS', device_id: 'proc-f06' } })).json();
    const guruLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'G-01', password: 'GuruMlati2026', role_hint: 'GURU', device_id: 'guru-f06' } })).json();
    const s1Old = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-f06-old' } })).json();
    const s2Log = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's2-f06-old' } })).json();

    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${admLog.accessToken}` }, payload: { current_password: 'AdminMlati2026' } });

    const tr1 = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Perangkat bermasalah', confirm_action: true },
    });
    expect(tr1.statusCode).toBe(200);
    const ticket1 = tr1.json().transferTicket as string;

    // Fenced session & old refresh token are dead permanently
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${s1Old.accessToken}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/auth/refresh', payload: { refresh_token: s1Old.refreshToken, device_id: 's1-f06-old' } })).statusCode).toBe(401);

    // Un-ticketed login during pending transfer MUST NOT bypass -> 409 SUPERVISED_TRANSFER_REQUIRED
    const noTicket = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-bypass' },
    });
    expect(noTicket.statusCode).toBe(409);
    expect(noTicket.json().error).toBe('SUPERVISED_TRANSFER_REQUIRED');
    expect(noTicket.json().requiresSupervisedTransfer).toBe(true);

    // Wrong ticket rejected -> 409 INVALID_OR_EXPIRED_TRANSFER_TICKET
    const wrongTicket = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-wrong', transfer_ticket: 'wrong-ticket-value' },
    });
    expect(wrongTicket.statusCode).toBe(409);
    expect(wrongTicket.json().error).toBe('INVALID_OR_EXPIRED_TRANSFER_TICKET');

    // Expire ticket1 (> 5 min) -> expired ticket fails AND un-ticketed login STILL fails with SUPERVISED_TRANSFER_TICKET_EXPIRED
    state.clockMs += 305_000;
    const expTicketLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-exp-t', transfer_ticket: ticket1 },
    });
    expect(expTicketLogin.statusCode).toBe(409);
    expect(expTicketLogin.json().error).toBe('INVALID_OR_EXPIRED_TRANSFER_TICKET');

    const expNoTicketLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-exp-noticket' },
    });
    expect(expNoTicketLogin.statusCode).toBe(409);
    expect(expNoTicketLogin.json().error).toBe('SUPERVISED_TRANSFER_TICKET_EXPIRED');

    // Supervisor re-issues transfer -> supersedes expired hold and issues ticket2
    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${admLog.accessToken}` }, payload: { current_password: 'AdminMlati2026' } });
    const tr2 = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Terbit ulang tiket kadaluwarsa', confirm_action: true },
    });
    expect(tr2.statusCode).toBe(200);
    const ticket2 = tr2.json().transferTicket as string;

    // Concurrent ticket consumption race -> strictly ONE wins (200), others 409 INVALID_OR_EXPIRED_TRANSFER_TICKET
    const [raceA, raceB] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-new-1', transfer_ticket: ticket2 } }),
      app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-new-2', transfer_ticket: ticket2 } }),
    ]);
    expect([raceA.statusCode, raceB.statusCode].sort()).toEqual([200, 409]);
    const winnerNew = raceA.statusCode === 200 ? raceA.json() : raceB.json();

    // Ticket2 cannot be replayed after consumption
    const replayTicket2 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-new-3', transfer_ticket: ticket2 },
    });
    expect(replayTicket2.statusCode).toBe(409);
    expect(replayTicket2.json().error).toBe('INVALID_OR_EXPIRED_TRANSFER_TICKET');

    // Cancel lifecycle: issue tr3 for S-001 -> cancel authorization & release hold without restoring fenced session
    const tr3 = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Akan dibatalkan', confirm_action: true },
    });
    expect(tr3.statusCode).toBe(200);
    const ticket3 = tr3.json().transferTicket as string;
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${winnerNew.accessToken}` } })).statusCode).toBe(401);

    // GURU, SISWA, and out-of-scope PENGAWAS rejected on cancel
    const guruCancel = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer/cancel',
      headers: { authorization: `Bearer ${guruLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Batal', confirm_action: true, reauth_password: 'GuruMlati2026' },
    });
    expect(guruCancel.statusCode).toBe(403);

    const stuCancel = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer/cancel',
      headers: { authorization: `Bearer ${s2Log.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Batal', confirm_action: true, reauth_password: 'Siswa1234' },
    });
    expect(stuCancel.statusCode).toBe(403);

    const outCancel = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer/cancel',
      headers: { authorization: `Bearer ${procLog.accessToken}` },
      payload: { target_user_id: ids.student2Uid, reason: 'Luar ruang', confirm_action: true },
    });
    expect(outCancel.statusCode).toBe(403);
    expect(outCancel.json().error).toBe('FORBIDDEN');

    const okCancel = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer/cancel',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Siswa batal pindah', confirm_action: true },
    });
    expect(okCancel.statusCode).toBe(200);
    expect(okCancel.json()).toMatchObject({ cancelled: true, status: 'CANCELLED', targetUserId: ids.student1Uid });

    // Old fenced session stays dead, cancelled ticket3 invalid, and fresh un-ticketed login works again
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { authorization: `Bearer ${winnerNew.accessToken}` } })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-t3', transfer_ticket: ticket3 } })).statusCode
    ).toBe(409);

    const afterCancelLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-fresh' },
    });
    expect(afterCancelLogin.statusCode).toBe(200);

    // Admin credential reset also recovers/clears a pending transfer hold safely
    const tr4 = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}` },
      payload: { target_user_id: ids.student1Uid, reason: 'Pemulihan reset', confirm_action: true },
    });
    expect(tr4.statusCode).toBe(200);
    const admReset = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/reset-credential',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'f06-reset-key' },
      payload: { role: 'SISWA', entity_id: 'S-001', new_password: 'ResetPass2026', reauth_password: 'AdminMlati2026' },
    });
    expect(admReset.statusCode).toBe(200);
    const postResetLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'ResetPass2026', role_hint: 'SISWA', device_id: 's1-post-reset' },
    });
    expect(postResetLogin.statusCode).toBe(200);
  });

  it('Gate 18 (F07): enforces secret-free transactional idempotency, concurrent deduplication, SET_STAFF_CAPABILITIES TX hook & strict key-reuse conflicts', async () => {
    const ids = await seedFixtureUsers(state);
    const admLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f07-1' } })).json();
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-f07' } });
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's2-f07' } });

    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${admLog.accessToken}` }, payload: { current_password: 'AdminMlati2026' } });

    // Concurrent duplicate AUTHORIZE_TRANSFER -> single transfer issued, replay omits transferTicket
    const [dup1, dup2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'f07-concurrent-xfer' },
        payload: { target_user_id: ids.student1Uid, reason: 'Idemp race', confirm_action: true },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/sessions/transfer',
        headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'f07-concurrent-xfer' },
        payload: { target_user_id: ids.student1Uid, reason: 'Idemp race', confirm_action: true },
      }),
    ]);
    expect([dup1.statusCode, dup2.statusCode]).toEqual([200, 200]);
    const dupBodies = [dup1.json(), dup2.json()];
    const firstBody = dupBodies.find((b) => !b.idempotentReplay)!;
    const secondBody = dupBodies.find((b) => b.idempotentReplay === true)!;
    expect(typeof firstBody.transferTicket).toBe('string');
    expect(secondBody.ticketNotReplayed).toBe(true);
    expect(secondBody.transferTicket).toBeUndefined();
    expect(secondBody.transferId).toBe(firstBody.transferId);
    expect(state.transfers.size).toBe(1);

    // Payload mismatch reuse on same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSE_CONFLICT
    const payloadMismatch = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'f07-concurrent-xfer' },
      payload: { target_user_id: ids.student1Uid, reason: 'Alasan diubah', confirm_action: true },
    });
    expect(payloadMismatch.statusCode).toBe(409);
    expect(payloadMismatch.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // Cross-action reuse by ADMIN (AUTHORIZE_TRANSFER -> REVOKE_SESSION) -> 409 IDEMPOTENCY_KEY_REUSE_CONFLICT
    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${admLog.accessToken}` }, payload: { current_password: 'AdminMlati2026' } });
    const admXfer = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-shared-key' },
      payload: { target_user_id: ids.student2Uid, reason: 'Admin pindah ruang', confirm_action: true },
    });
    expect(admXfer.statusCode).toBe(200);

    const crossAction = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/revoke',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-shared-key' },
      payload: { target_user_id: ids.guruUid, reason: 'Cross action reuse', confirm_action: true },
    });
    expect(crossAction.statusCode).toBe(409);
    expect(crossAction.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // SET_STAFF_CAPABILITIES concurrent transactional idempotency (withVerifiedSessionDbContext hook)
    const [cap1, cap2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/auth/accounts/staff-capabilities',
        headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-cap-key' },
        payload: { id_pengawas: 'G-01', is_teacher: true, is_proctor: true, assigned_mapel: ['MTK-12', 'FIS-12'], confirm_action: true },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/accounts/staff-capabilities',
        headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-cap-key' },
        payload: { id_pengawas: 'G-01', is_teacher: true, is_proctor: true, assigned_mapel: ['MTK-12', 'FIS-12'], confirm_action: true },
      }),
    ]);
    expect([cap1.statusCode, cap2.statusCode]).toEqual([200, 200]);
    expect([cap1.json(), cap2.json()].some((b) => b.idempotentReplay === true)).toBe(true);
    expect(state.auditLogs.filter((l) => l.eventType === 'SET_STAFF_CAPABILITIES').length).toBe(1);

    // REVOKE_SESSION, ADMIN_PROVISION, ADMIN_RESET_CREDENTIAL, SET_ACCOUNT_STATUS idempotency + zero secrets
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'G-01', password: 'GuruMlati2026', role_hint: 'GURU', device_id: 'guru-f07-rev' } });
    const revOk = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/revoke',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-rev-k' },
      payload: { target_user_id: ids.guruUid, reason: 'Uji revoke idempoten', confirm_action: true },
    });
    expect(revOk.statusCode).toBe(200);
    const revReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/revoke',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-rev-k' },
      payload: { target_user_id: ids.guruUid, reason: 'Uji revoke idempoten', confirm_action: true },
    });
    expect(revReplay.statusCode).toBe(200);
    expect(revReplay.json().idempotentReplay).toBe(true);

    const rstOk = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/reset-credential',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-rst-k' },
      payload: { role: 'SISWA', entity_id: 'S-001', new_password: 'F07ResetPass9' },
    });
    expect(rstOk.statusCode).toBe(200);
    const rstReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/reset-credential',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-rst-k' },
      payload: { role: 'SISWA', entity_id: 'S-001', new_password: 'F07ResetPass9' },
    });
    expect(rstReplay.statusCode).toBe(200);
    expect(rstReplay.json().idempotentReplay).toBe(true);

    const statusOk = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/status',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-st-k' },
      payload: { target_user_id: ids.student2Uid, active: false, confirm_action: true },
    });
    expect(statusOk.statusCode).toBe(200);
    const statusReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/status',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-st-k' },
      payload: { target_user_id: ids.student2Uid, active: false, confirm_action: true },
    });
    expect(statusReplay.statusCode).toBe(200);
    expect(statusReplay.json().idempotentReplay).toBe(true);

    const provOk = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/provision',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-prov-k' },
      payload: { role: 'SISWA', entity_id: 'S-777', nama: 'Siswa F07', kelas: 'XII-A', username: 'f07siswa', initial_password: 'Password123' },
    });
    expect(provOk.statusCode).toBe(200);
    const provReplay = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/provision',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'adm-prov-k' },
      payload: { role: 'SISWA', entity_id: 'S-777', nama: 'Siswa F07', kelas: 'XII-A', username: 'f07siswa', initial_password: 'Password123' },
    });
    expect(provReplay.statusCode).toBe(200);
    expect(provReplay.json().idempotentReplay).toBe(true);

    // Cross-session reuse rejected: ADM logs out, logs back in (new session_id), reuses 'adm-prov-k' -> 409
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${admLog.accessToken}` } });
    const admLog2 = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f07-2' } })).json();
    const crossSession = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/provision',
      headers: { authorization: `Bearer ${admLog2.accessToken}`, 'idempotency-key': 'adm-prov-k' },
      payload: { role: 'SISWA', entity_id: 'S-777', nama: 'Siswa F07', kelas: 'XII-A', username: 'f07siswa', initial_password: 'Password123', reauth_password: 'AdminMlati2026' },
    });
    expect(crossSession.statusCode).toBe(409);
    expect(crossSession.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // Every persisted idempotency entry contains ZERO plaintext secrets or tickets
    for (const entry of state.idempotency.values()) {
      expect(() => assertNoSecretKeysInIdempotency(entry.responseBody)).not.toThrow();
    }
  });

  it('Gate 19 (F08): binds verified auth_version & role authorization across PREPARE->ACQUIRE, reauth, password change & sensitive mutations', async () => {
    const ids = await seedFixtureUsers(state);

    // 1. Login TOCTOU after password reset between PREPARE and ACQUIRE -> 401 STALE_CREDENTIAL_VERIFICATION
    state.toctouHooks = {
      onBeforeAcquire: (uid) => {
        if (uid === ids.student1Uid) {
          state.users.get(uid)!.authVersion += 1;
        }
      },
    };
    const staleLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-toctou-1' },
    });
    expect(staleLogin.statusCode).toBe(401);
    expect(staleLogin.json().error).toBe('STALE_CREDENTIAL_VERIFICATION');
    expect([...state.sessions.values()].filter((x) => x.userId === ids.student1Uid)).toHaveLength(0);
    expect(state.auditLogs.some((a) => a.eventType === 'LOGIN_TOCTOU_REJECTED' && a.userId === ids.student1Uid)).toBe(true);

    // 2. Login TOCTOU after account deactivation between PREPARE and ACQUIRE -> 401 ACCOUNT_DISABLED_OR_LOCKED
    state.toctouHooks = {
      onBeforeAcquire: (uid) => {
        if (uid === ids.student2Uid) {
          state.users.get(uid)!.disabledAt = state.clockMs;
          state.roles.get(uid)!.active = false;
        }
      },
    };
    const deactivatedLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's2-toctou-deact' },
    });
    expect(deactivatedLogin.statusCode).toBe(401);
    expect(deactivatedLogin.json().error).toBe('ACCOUNT_DISABLED_OR_LOCKED');

    // 3. Login TOCTOU after authorization change (isProctor revoked on GP-01 between PREPARE & ACQUIRE)
    state.toctouHooks = {
      onBeforeAcquire: (uid) => {
        if (uid === ids.dualStaffUid) {
          state.proctors.get('GP-01')!.isProctor = false;
        }
      },
    };
    const roleRevokedLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'GP-01', password: 'GuruMlati2026', role_hint: 'PENGAWAS', device_id: 'gp-toctou-role' },
    });
    expect(roleRevokedLogin.statusCode).toBe(401);
    expect(roleRevokedLogin.json().error).toBe('STALE_CREDENTIAL_VERIFICATION');

    // 4. Reauthentication TOCTOU: GET_PASSWORD_HASH passes, authVersion changes before RECORD_REAUTH -> rejected 401 & lastReauthAt untouched
    state.toctouHooks = undefined;
    const procLog = (await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'P-01', password: 'GuruMlati2026', role_hint: 'PENGAWAS', device_id: 'proc-f08' },
    })).json();
    const procSessId = procLog.session.sessionId as string;

    let reauthHookFired = false;
    state.toctouHooks = {
      onBeforeRecordReauth: (uid) => {
        if (uid === ids.proctorUid) {
          reauthHookFired = true;
          state.users.get(uid)!.authVersion += 1;
        }
      },
    };
    const staleReauth = await app.inject({
      method: 'POST',
      url: '/api/auth/reauth',
      headers: { authorization: `Bearer ${procLog.accessToken}` },
      payload: { current_password: 'GuruMlati2026' },
    });
    expect(reauthHookFired).toBe(true);
    expect(staleReauth.statusCode).toBe(401);
    expect(staleReauth.json().error).toBe('STALE_CREDENTIAL_VERIFICATION');
    expect(state.sessions.get(procSessId)?.lastReauthAt).toBeNull();

    // 5. Change-own-password TOCTOU: authVersion changes between GET_PASSWORD_HASH and CHANGE_OWN_PASSWORD -> rejected 401 without clobbering password
    state.toctouHooks = undefined;
    const s1Clean = (await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-chg-toctou' },
    })).json();
    const origS1Hash = state.users.get(ids.student1Uid)!.passwordHash;
    let chgHookFired = false;
    state.toctouHooks = {
      onBeforeChangePassword: (uid) => {
        if (uid === ids.student1Uid) {
          chgHookFired = true;
          state.users.get(uid)!.authVersion += 1;
        }
      },
    };
    const staleChg = await app.inject({
      method: 'POST',
      url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${s1Clean.accessToken}` },
      payload: { current_password: 'Siswa1234', new_password: 'StaleNewPassword9' },
    });
    expect(chgHookFired).toBe(true);
    expect(staleChg.statusCode).toBe(401);
    expect(staleChg.json().error).toBe('STALE_CREDENTIAL_VERIFICATION');
    expect(state.users.get(ids.student1Uid)!.passwordHash).toBe(origS1Hash);

    // 6. Sensitive TX caller TOCTOU (SET_STAFF_CAPABILITIES via BEGIN_IDEMPOTENT_TX)
    state.toctouHooks = undefined;
    const admLog = (await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f08' },
    })).json();
    let txHookFired = false;
    state.toctouHooks = {
      onBeforeSensitiveTx: (uid) => {
        if (uid === ids.adminUid) {
          txHookFired = true;
          state.users.get(uid)!.authVersion += 1;
        }
      },
    };
    const staleCap = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/staff-capabilities',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': 'f08-cap-toctou' },
      payload: { id_pengawas: 'G-01', is_teacher: true, is_proctor: true, confirm_action: true, reauth_password: 'AdminMlati2026' },
    });
    expect(txHookFired).toBe(true);
    expect(staleCap.statusCode).toBe(401);
    expect(staleCap.json().error).toBe('STALE_CREDENTIAL_VERIFICATION');
  });

  it('Gate 20 (F07 residual): enforces actor/session/action/fingerprint binding on RESERVED records and prevents dangling reservations on rejected operations', async () => {
    const ids = await seedFixtureUsers(state);
    state.toctouHooks = undefined;

    const admLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f07r' } })).json();
    const procLog = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'P-01', password: 'GuruMlati2026', role_hint: 'PENGAWAS', device_id: 'proc-f07r' } })).json();
    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${admLog.accessToken}` }, payload: { current_password: 'AdminMlati2026' } });
    await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { authorization: `Bearer ${procLog.accessToken}` }, payload: { current_password: 'GuruMlati2026' } });

    // 1. Pre-existing RESERVED record MUST enforce actor, session, action & payload fingerprint!
    const admSessId = admLog.session.sessionId as string;
    const rawResvKey = 'pre-reserved-key-1';
    const admKeyHash = sha256Hex(`${ids.adminUid}:${rawResvKey}`);
    const fpAuthorizeS1 = sha256Hex(
      `AUTHORIZE_TRANSFER:{"confirm_action":true,"exam_attempt_id":null,"reason":"Alasan resmi","target_user_id":"${ids.student1Uid}"}`
    );
    state.idempotency.set(admKeyHash, {
      key: admKeyHash,
      actorUserId: ids.adminUid,
      actorSessionId: admSessId,
      actionName: 'AUTHORIZE_TRANSFER',
      idempotencyKeyHash: admKeyHash,
      requestFingerprintHash: fpAuthorizeS1,
      status: 'RESERVED',
      committedReserved: true,
      responseStatus: 200,
      responseBody: {},
      waiterPromise: Promise.resolve(),
      waiterResolve: () => undefined,
    });

    // 1a. Identical parameters hitting unresolved RESERVED record -> 409 IDEMPOTENCY_RESERVATION_IN_PROGRESS (never replayed/reclaimed)
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-001', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's1-rsv' } });
    const sameOnReserved = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': rawResvKey },
      payload: { target_user_id: ids.student1Uid, reason: 'Alasan resmi', confirm_action: true },
    });
    expect(sameOnReserved.statusCode).toBe(409);
    expect(sameOnReserved.json().error).toBe('IDEMPOTENCY_RESERVATION_IN_PROGRESS');

    // 1b. Different payload on RESERVED record -> 409 IDEMPOTENCY_KEY_REUSE_CONFLICT
    const diffPayloadOnReserved = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': rawResvKey },
      payload: { target_user_id: ids.student1Uid, reason: 'Alasan beda', confirm_action: true },
    });
    expect(diffPayloadOnReserved.statusCode).toBe(409);
    expect(diffPayloadOnReserved.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // 1c. Different action (REVOKE_SESSION) on RESERVED record -> 409 IDEMPOTENCY_KEY_REUSE_CONFLICT
    const diffActionOnReserved = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/revoke',
      headers: { authorization: `Bearer ${admLog.accessToken}`, 'idempotency-key': rawResvKey },
      payload: { target_user_id: ids.student1Uid, reason: 'Revoke hijack', confirm_action: true },
    });
    expect(diffActionOnReserved.statusCode).toBe(409);
    expect(diffActionOnReserved.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // 1d. Different session of same actor on RESERVED record -> 409 IDEMPOTENCY_KEY_REUSE_CONFLICT
    await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${admLog.accessToken}` } });
    const admLogNew = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'ADM-01', password: 'AdminMlati2026', role_hint: 'ADMIN', device_id: 'adm-f07r-2' } })).json();
    const diffSessOnReserved = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLogNew.accessToken}`, 'idempotency-key': rawResvKey },
      payload: { target_user_id: ids.student1Uid, reason: 'Alasan resmi', confirm_action: true, reauth_password: 'AdminMlati2026' },
    });
    expect(diffSessOnReserved.statusCode).toBe(409);
    expect(diffSessOnReserved.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');

    // 2. Rejected operations (PROCTOR_OUT_OF_SCOPE, NO_ACTIVE_SESSION_TO_TRANSFER, DB rollback in SET_STAFF_CAPABILITIES)
    // leave ZERO dangling RESERVED entries in state.idempotency!
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { identifier: 'S-002', password: 'Siswa1234', role_hint: 'SISWA', device_id: 's2-scope' } });
    const outScopeRej = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${procLog.accessToken}`, 'idempotency-key': 'proc-rej-key' },
      payload: { target_user_id: ids.student2Uid, reason: 'Luar ruang', confirm_action: true },
    });
    expect(outScopeRej.statusCode).toBe(403);
    const rejHash = sha256Hex(`${ids.proctorUid}:proc-rej-key`);
    expect(state.idempotency.get(rejHash)).toBeUndefined();

    // An authorized Admin can issue a transfer after the rejected Proctor request.
    const legitTransfer = await app.inject({
      method: 'POST',
      url: '/api/auth/sessions/transfer',
      headers: { authorization: `Bearer ${admLogNew.accessToken}`, 'idempotency-key': 'proc-rej-key' },
      payload: { target_user_id: ids.student1Uid, reason: 'Dalam ruang sah', confirm_action: true, reauth_password: 'AdminMlati2026' },
    });
    expect(legitTransfer.statusCode).toBe(200);

    // Failed DB callback inside SET_STAFF_CAPABILITIES rolls back transaction & leaves zero RESERVED row
    const failCap = await app.inject({
      method: 'POST',
      url: '/api/auth/accounts/staff-capabilities',
      headers: { authorization: `Bearer ${admLogNew.accessToken}`, 'idempotency-key': 'cap-rollback-k' },
      payload: { id_pengawas: 'G-NONEXISTENT', is_teacher: true, is_proctor: false, confirm_action: true, reauth_password: 'AdminMlati2026' },
    });
    expect(failCap.statusCode).toBe(500);
    expect(state.idempotency.get(sha256Hex(`${ids.adminUid}:cap-rollback-k`))).toBeUndefined();

    // 3. Concurrent SET_STAFF_CAPABILITIES with same Idempotency-Key & conflicting payloads -> 1 succeeds (200), 1 conflicts (409)
    const [concOk, concConflict] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/auth/accounts/staff-capabilities',
        headers: { authorization: `Bearer ${admLogNew.accessToken}`, 'idempotency-key': 'cap-race-conflict-k' },
        payload: { id_pengawas: 'G-01', is_teacher: true, is_proctor: true, confirm_action: true, reauth_password: 'AdminMlati2026' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/auth/accounts/staff-capabilities',
        headers: { authorization: `Bearer ${admLogNew.accessToken}`, 'idempotency-key': 'cap-race-conflict-k' },
        payload: { id_pengawas: 'G-01', is_teacher: true, is_proctor: false, confirm_action: true, reauth_password: 'AdminMlati2026' },
      }),
    ]);
    expect([concOk.statusCode, concConflict.statusCode].sort()).toEqual([200, 409]);
    const conflictResp = concOk.statusCode === 409 ? concOk : concConflict;
    expect(conflictResp.json().error).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');
  });
});
