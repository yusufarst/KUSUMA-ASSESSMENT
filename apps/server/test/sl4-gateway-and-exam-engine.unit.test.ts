import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ValidateSessionPayload } from '../src/auth/internalAuthDb.js';
import { createAuthService, type AuthService, type AuthenticatedContext } from '../src/auth/service.js';
import {
  AuthServiceError,
  type AccountEnv,
  type ApprovedAppRole,
  type AuthDbPool,
  type AuthPoolClient,
  type VerifiedAuthSession,
} from '../src/auth/types.js';
import { validateEnv } from '../src/config/env.js';
import {
  APPROVED_MIGRATION_MANIFEST,
  HISTORICAL_SL2_BASELINE_COUNT,
  HISTORICAL_SL3_BASELINE_COUNT,
  assertHistoricalBaselinePinned,
  assertSl3BaselinePinned,
  assertSl4BaselinePinned,
  HISTORICAL_SL4_BASELINE_MANIFEST,
} from '../src/db/migrationManifest.js';
import { SL6_ACX_CLIENT_CONTRACT } from '../src/gateway/acxGuard.js';
import { DENIED_RPCS, RPC_REGISTRY } from '../src/gateway/rpcRegistry.js';
import { GLOBAL_NEVER_READ_COLUMNS, REST_TABLE_REGISTRY } from '../src/gateway/tableRegistry.js';

const __filename = fileURLToPath(import.meta.url);
const serverRoot = path.resolve(path.dirname(__filename), '..');

const unitConfig = validateEnv({
  NODE_ENV: 'test',
  MAS_SERVER_HOST: '127.0.0.1',
  MAS_SERVER_PORT: '3100',
  MAS_DB_HOST: '127.0.0.1',
  MAS_DB_PORT: '55432',
  MAS_DB_NAME: 'mas_v4_sl2_test',
  MAS_DB_RUNTIME_USER: 'mas_app_runtime',
  MAS_DB_RUNTIME_PASSWORD: 'unit-test-password-placeholder',
  MAS_JWT_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_COOKIE_SECRET: crypto.randomBytes(32).toString('base64url'),
  MAS_BOOTSTRAP_SECRET: 'DISABLED',
});

interface RecordedQuery {
  readonly sql: string;
  readonly values: unknown[];
}

interface MockGatewayOptions {
  continuityBehavior?: 'ACTIVE' | 'INACTIVE' | 'DB_ERROR' | 'CONFLICTING_HEARTBEAT';
  proctorRedeemBehavior?: 'SUCCESS' | 'INVALID' | 'EXHAUSTED';
  reconcileBehavior?:
    | 'SUCCESS'
    | 'EQUAL_REVISION_CONFLICT'
    | 'ATTEMPT_BLOCKED'
    | 'EXAM_DEADLINE_EXPIRED'
    | 'CROSS_ATTEMPT_GRANT_FORBIDDEN'
    | 'GENERIC_TRANSFER_FORBIDDEN'
    | 'RECOVERY_GRANT_ALREADY_CONSUMED';
  authorizeGrantBehavior?: 'SUCCESS' | 'CROSS_ATTEMPT_GRANT_FORBIDDEN' | 'GENERIC_TRANSFER_FORBIDDEN';
  reauthShouldSucceed?: boolean;
  initialIdemConflict?: boolean;
  delayMutationMs?: number;
}

function makeAuthCtx(
  role: ApprovedAppRole,
  opts?: {
    userId?: string;
    mustChangePassword?: boolean;
    accountEnv?: AccountEnv;
    linkedEntityId?: string;
  }
): AuthenticatedContext {
  const userId = opts?.userId ?? crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const accountEnv: AccountEnv = opts?.accountEnv ?? 'OFFICIAL';
  const linkedEntityId = opts?.linkedEntityId ?? `${role}-UNIT-01`;

  const session: VerifiedAuthSession = {
    userId,
    sessionId,
    role,
    linkedEntityId,
    displayName: `Unit ${role}`,
    mustChangePassword: Boolean(opts?.mustChangePassword),
    credentialState: 'ACTIVE',
    isTeacher: role === 'GURU',
    isProctor: role === 'PENGAWAS',
    assignedMapel: role === 'GURU' ? ['MTK'] : [],
    accountEnv,
    authVersion: 1,
    sessionVersion: 1,
    lastReauthAt: new Date().toISOString(),
    deviceId: 'unit-device-01',
    clientType: 'API_CLIENT',
  };

  const claimContext: ValidateSessionPayload = {
    userId,
    sessionId,
    authVersion: 1,
    sessionVersion: 1,
    accountEnv,
    lockForMutation: false,
  };

  return { session, claimContext };
}

function createMockHarness(
  tokens: Record<string, AuthenticatedContext>,
  opts: MockGatewayOptions = {}
): {
  pool: AuthDbPool;
  authService: AuthService;
  recordedQueries: RecordedQuery[];
  lockForMutationCalls: Array<{ userId: string; sessionId: string; lockForMutation: boolean }>;
  fencedSessionIds: Set<string>;
  auditRecords: Array<{ actionName: string; confirmedExplicitly: boolean; targetResource: string }>;
  continuityMode: { value: 'ACTIVE' | 'INACTIVE' | 'DB_ERROR' | 'CONFLICTING_HEARTBEAT' };
  reauthMode: { valid: boolean };
} {
  const recordedQueries: RecordedQuery[] = [];
  const lockForMutationCalls: Array<{ userId: string; sessionId: string; lockForMutation: boolean }> = [];
  const fencedSessionIds = new Set<string>();
  const auditRecords: Array<{ actionName: string; confirmedExplicitly: boolean; targetResource: string }> = [];
  const idemStore = new Map<
    string,
    { fp: string; status: 'RESERVED' | 'COMPLETED'; statusCode: number; summary: Record<string, unknown> }
  >();
  const continuityMode = { value: opts.continuityBehavior ?? 'INACTIVE' };
  const reauthMode = { valid: opts.reauthShouldSucceed ?? true };

  const pool: AuthDbPool = {
    async connect(): Promise<AuthPoolClient> {
      let activeCtxUserId = '';
      let activeCtxSessionId = '';
      const txReservedIdemKeys: string[] = [];

      return {
        async query(queryTextOrConfig, values) {
          const sql = typeof queryTextOrConfig === 'string' ? queryTextOrConfig : queryTextOrConfig.text;
          const params = Array.isArray(values)
            ? values
            : typeof queryTextOrConfig === 'object' && Array.isArray(queryTextOrConfig.values)
              ? queryTextOrConfig.values
              : [];

          const trimmedUpper = sql.trim().toUpperCase();
          if (
            /^(BEGIN|COMMIT|ROLLBACK|DISCARD|SAVEPOINT|RELEASE)\b/.test(trimmedUpper) ||
            trimmedUpper.startsWith('RESET ALL;') ||
            sql.includes('SET LOCAL') ||
            sql.includes('set_config(')
          ) {
            if (trimmedUpper.startsWith('ROLLBACK') && !trimmedUpper.startsWith('ROLLBACK TO')) {
              for (const k of txReservedIdemKeys) {
                const row = idemStore.get(k);
                if (row?.status === 'RESERVED') {
                  idemStore.delete(k);
                }
              }
              txReservedIdemKeys.length = 0;
            }
            if (trimmedUpper.startsWith('COMMIT')) {
              txReservedIdemKeys.length = 0;
            }
            if (sql.includes("set_config('request.jwt.claims'")) {
              const raw = String(params[0] ?? '{}');
              const parsed = JSON.parse(raw) as { sub?: string; sid?: string };
              activeCtxUserId = parsed.sub ?? '';
              activeCtxSessionId = parsed.sid ?? '';
            }
            const cmd = trimmedUpper.split(/\s+/)[0] ?? 'OK';
            return { rows: [], command: cmd, rowCount: 0, oid: 0, fields: [] } as never;
          }

          if (sql.includes('auth.rpc_internal_verify_session_and_credentials')) {
            const payload = JSON.parse(String(params[0] ?? '{}')) as {
              user_id?: string;
              session_id?: string;
              lock_for_mutation?: boolean;
            };
            const ctxId = payload.user_id || activeCtxUserId;
            const sessId = payload.session_id || activeCtxSessionId;
            const matched = Object.values(tokens).find((c) => c.session.userId === ctxId);
            const s = (matched ?? Object.values(tokens)[0]!).session;
            lockForMutationCalls.push({
              userId: ctxId,
              sessionId: sessId || s.sessionId,
              lockForMutation: Boolean(payload.lock_for_mutation),
            });
            if (fencedSessionIds.has(sessId || s.sessionId)) {
              return {
                rows: [{ result: { valid: false, code: 'SESSION_FENCED_OR_REVOKED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            return {
              rows: [
                {
                  result: {
                    valid: true,
                    user_id: s.userId,
                    session_id: s.sessionId,
                    role: s.role,
                    linked_entity_id: s.linkedEntityId,
                    display_name: s.displayName,
                    must_change_password: s.mustChangePassword,
                    credential_state: s.credentialState,
                    is_teacher: s.isTeacher,
                    is_proctor: s.isProctor,
                    assigned_mapel: s.assignedMapel,
                    account_env: s.accountEnv,
                    auth_version: s.authVersion,
                    session_version: s.sessionVersion,
                    last_reauth_at: s.lastReauthAt,
                    device_id: s.deviceId,
                    client_type: s.clientType,
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          recordedQueries.push({ sql, values: [...params] });

          if (sql.includes('public.rpc_get_exam_continuity_status') || sql.includes('public.rpc_lock_exam_maintenance')) {
            if (continuityMode.value === 'DB_ERROR') {
              throw new Error('SIMULATED_PG_CONTINUITY_TIMEOUT');
            }
            return {
              rows: [
                {
                  status: {
                    continuity_state: continuityMode.value === 'CONFLICTING_HEARTBEAT' ? 'INACTIVE' : continuityMode.value,
                    disruptive_ops_blocked: continuityMode.value === 'ACTIVE',
                    active_in_progress_attempts: continuityMode.value === 'ACTIVE' ? 12 : 0,
                    open_official_sessions: continuityMode.value === 'ACTIVE' ? 1 : 0,
                    recent_active_heartbeats: continuityMode.value === 'ACTIVE' || continuityMode.value === 'CONFLICTING_HEARTBEAT' ? 10 : 0,
                    period_id: 'ASAS-2026-GANJIL',
                    server_now: '2026-11-29T10:00:00.000Z',
                  },
                  result: {
                    continuity_state: continuityMode.value,
                    disruptive_ops_blocked: continuityMode.value !== 'INACTIVE',
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_claim_operational_action_idempotency')) {
            const key = `${activeCtxUserId}:${activeCtxSessionId}:${String(params[0] ?? '')}:${String(params[1] ?? '')}`;
            const fp = String(params[2] ?? '');
            const existing = idemStore.get(key);
            if (!existing) {
              idemStore.set(key, { fp, status: 'RESERVED', statusCode: 200, summary: {} });
              txReservedIdemKeys.push(key);
              return {
                rows: [{ res: { claimed: true, replay: false, conflict: false } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (existing.fp !== fp || opts.initialIdemConflict) {
              return {
                rows: [{ res: { claimed: false, replay: false, conflict: true, code: 'IDEMPOTENCY_KEY_REUSE_CONFLICT' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (existing.status === 'RESERVED') {
              return {
                rows: [{ res: { claimed: false, replay: false, conflict: true, code: 'IDEMPOTENCY_RESERVATION_IN_PROGRESS' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            return {
              rows: [
                {
                  res: {
                    claimed: false,
                    replay: true,
                    conflict: false,
                    response_status: existing.statusCode,
                    response_summary: existing.summary,
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_finalize_operational_action_idempotency')) {
            const key = `${activeCtxUserId}:${activeCtxSessionId}:${String(params[0] ?? '')}:${String(params[1] ?? '')}`;
            const fp = String(params[2] ?? '');
            const statusCode = Number(params[3] ?? 200);
            const summary = JSON.parse(String(params[4] ?? '{}')) as Record<string, unknown>;
            idemStore.set(key, { fp, status: 'COMPLETED', statusCode, summary });
            return {
              rows: [{ res: { finalized: true } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_record_operational_action_audit')) {
            auditRecords.push({
              actionName: String(params[0] ?? ''),
              targetResource: String(params[1] ?? ''),
              confirmedExplicitly: Boolean(params[4]),
            });
            return {
              rows: [{ res: { recorded: true, audit_id: crypto.randomUUID() } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_authorize_exam_recovery_grant')) {
            if (opts.authorizeGrantBehavior === 'CROSS_ATTEMPT_GRANT_FORBIDDEN') {
              return {
                rows: [{ result: { granted: false, error_code: 'CROSS_ATTEMPT_GRANT_FORBIDDEN' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.authorizeGrantBehavior === 'GENERIC_TRANSFER_FORBIDDEN') {
              return {
                rows: [{ result: { granted: false, error_code: 'GENERIC_TRANSFER_FORBIDDEN' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            return {
              rows: [
                {
                  result: {
                    granted: true,
                    grant_id: crypto.randomUUID(),
                    expected_reset_count: 0,
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_reconcile_supervised_answers')) {
            if (opts.reconcileBehavior === 'EQUAL_REVISION_CONFLICT') {
              return {
                rows: [
                  {
                    result: {
                      reconciled: false,
                      error_code: 'EQUAL_REVISION_CONFLICT',
                      conflicting_question_ids: ['SOAL-001'],
                    },
                  },
                ],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.reconcileBehavior === 'ATTEMPT_BLOCKED') {
              return {
                rows: [{ result: { reconciled: false, error_code: 'ATTEMPT_BLOCKED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.reconcileBehavior === 'EXAM_DEADLINE_EXPIRED') {
              return {
                rows: [{ result: { reconciled: false, error_code: 'EXAM_DEADLINE_EXPIRED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.reconcileBehavior === 'CROSS_ATTEMPT_GRANT_FORBIDDEN') {
              return {
                rows: [{ result: { reconciled: false, error_code: 'CROSS_ATTEMPT_GRANT_FORBIDDEN' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.reconcileBehavior === 'GENERIC_TRANSFER_FORBIDDEN') {
              return {
                rows: [{ result: { reconciled: false, error_code: 'GENERIC_TRANSFER_FORBIDDEN' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.reconcileBehavior === 'RECOVERY_GRANT_ALREADY_CONSUMED') {
              return {
                rows: [{ result: { reconciled: false, error_code: 'RECOVERY_GRANT_ALREADY_CONSUMED' } }],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
          }

          if (sql.includes('public.rpc_redeem_proctor_token')) {
            if (opts.proctorRedeemBehavior === 'EXHAUSTED') {
              return {
                rows: [
                  {
                    result: {
                      redeemed: false,
                      error_code: 'TOKEN_ATTEMPTS_EXHAUSTED',
                      attempts_used: 5,
                      max_attempts: 5,
                      invalidated: true,
                      message: 'Batas 5 kali percobaan kode pembuka kunci tercapai.',
                    },
                  },
                ],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            if (opts.proctorRedeemBehavior === 'INVALID') {
              return {
                rows: [
                  {
                    result: {
                      redeemed: false,
                      error_code: 'TOKEN_INVALID',
                      attempts_used: 1,
                      max_attempts: 5,
                      invalidated: false,
                      message: 'Kode salah (1/5).',
                    },
                  },
                ],
                command: 'SELECT',
                rowCount: 1,
                oid: 0,
                fields: [],
              } as never;
            }
            return {
              rows: [{ result: { redeemed: true, unblocked: true, continuity_nonce: 'nonce-1' } }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('SELECT count(*)::int AS total FROM')) {
            return { rows: [{ total: 42 }], command: 'SELECT', rowCount: 1, oid: 0, fields: [] } as never;
          }

          if (sql.includes('FROM public."questions"')) {
            return {
              rows: [{ id: 'q-uuid-1', paket_id: 'MTK-10', id_soal: 'SOAL-001', urutan: 1 }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('FROM public.rpc_admin_list_questions')) {
            return {
              rows: [{ id: 'q-uuid-1', paket_id: 'MTK-10', id_soal: 'SOAL-001', kunci_jawaban: 'A' }],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (sql.includes('public.rpc_record_exam_integrity_event')) {
            return {
              rows: [
                {
                  result: {
                    recorded: true,
                    idempotent_replay: false,
                    server_verdict: 'ACCEPTED_NO_PENALTY',
                    trust_level: 'UNAVAILABLE',
                    penalty_applied: false,
                    answers_preserved: true,
                  },
                },
              ],
              command: 'SELECT',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          if (/^(INSERT|UPDATE|DELETE)/i.test(sql.trim())) {
            return {
              rows: [{ id: 'row-1', archived: true }],
              command: 'MUTATE',
              rowCount: 1,
              oid: 0,
              fields: [],
            } as never;
          }

          return {
            rows: [{ result: { ok: true, rpcExecuted: true } }],
            command: 'SELECT',
            rowCount: 1,
            oid: 0,
            fields: [],
          } as never;
        },
        release() {
          return undefined;
        },
        on() {
          return undefined;
        },
        off() {
          return undefined;
        },
      };
    },
  };

  const baseAuth = createAuthService({ config: unitConfig, pool });

  const authService: AuthService = {
    ...baseAuth,
    async authenticateBearer(bearerToken, options) {
      const ctx = tokens[bearerToken];
      if (!ctx) {
        throw new AuthServiceError('UNAUTHORIZED', 401, 'Token tidak valid.');
      }
      if (options?.requiredEnv && ctx.session.accountEnv !== options.requiredEnv) {
        throw new AuthServiceError(
          'ENV_SCOPE_MISMATCH',
          403,
          'Kredensial simulasi dilarang mengakses lingkungan resmi.'
        );
      }
      if (!options?.allowMustChangePassword && ctx.session.mustChangePassword) {
        throw new AuthServiceError('PASSWORD_CHANGE_REQUIRED', 403, 'Wajib ganti sandi awal.');
      }
      if (options?.requiredRoles && !options.requiredRoles.includes(ctx.session.role)) {
        throw new AuthServiceError('FORBIDDEN_ROLE', 403, 'Peran tidak diizinkan.');
      }
      return ctx;
    },
    async verifyReauthOrFreshWindow(_authCtx, reauthPassword) {
      if (reauthPassword === 'WRONG_PASS' || !reauthMode.valid) {
        throw new AuthServiceError('REAUTH_FAILED', 403, 'Verifikasi ulang kata sandi gagal.');
      }
      if (!reauthPassword && !reauthMode.valid) {
        throw new AuthServiceError('REAUTH_REQUIRED', 428, 'Reauth diperlukan.');
      }
      return true;
    },
  };

  return {
    pool,
    authService,
    recordedQueries,
    lockForMutationCalls,
    fencedSessionIds,
    auditRecords,
    continuityMode,
    reauthMode,
  };
}

describe('SL4 Static API Gateway, ACX, Continuity, DI/AC, and DS Isolation Unit Suite', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const a = apps.pop()!;
      await a.close();
    }
  });

  it('pins step 27 (immutable 0007) and append-only step 28 (0008) cleanly without disturbing SL2 (1..23) or SL3 (1..26) baselines', () => {
    assertHistoricalBaselinePinned(APPROVED_MIGRATION_MANIFEST);
    assertSl3BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(HISTORICAL_SL2_BASELINE_COUNT).toBe(23);
    expect(HISTORICAL_SL3_BASELINE_COUNT).toBe(26);
    // SL5 appends step 29 (0009) forward-only; the accepted 28-step SL4 prefix stays pinned byte-for-byte
    // (per-step names/hashes below + external ledger-prefix digest in assertSl4BaselinePinned).
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(28);
    expect(HISTORICAL_SL4_BASELINE_MANIFEST).toHaveLength(28);
    assertSl4BaselinePinned(APPROVED_MIGRATION_MANIFEST);
    expect(APPROVED_MIGRATION_MANIFEST[26]!.migrationName).toBe(
      '0007_sl4_exam_engine_integrity_and_gateway_contracts.sql'
    );
    expect(APPROVED_MIGRATION_MANIFEST[26]!.sha256).toBe(
      '66e5d4d40d344b2a0863bb251a60dc0e7c973e4e9074a61cf7a48504f4211b1f'
    );
    expect(APPROVED_MIGRATION_MANIFEST[27]!.migrationName).toBe(
      '0008_sl4_recovery_grants_and_acx_closure.sql'
    );
    expect(APPROVED_MIGRATION_MANIFEST[27]!.sha256).toBe(
      '8262351a78bd0907aa099bb13159d44c386df3b2e20c24319c13df6e1f9d756f'
    );
  });

  it('covers 100% of rest-table-contracts (27+4 internal denied) and application-rpc-contracts (43+5) with zero exposed secret columns', () => {
    const rtc = JSON.parse(
      fs.readFileSync(path.join(serverRoot, 'contracts/rest-table-contracts.json'), 'utf8')
    ) as { tables: Array<{ tableName?: string; name?: string }> };
    const arc = JSON.parse(
      fs.readFileSync(path.join(serverRoot, 'contracts/application-rpc-contracts.json'), 'utf8')
    ) as { rpcs: Array<{ name: string; classification: string }> };
    const matrix = JSON.parse(
      fs.readFileSync(path.join(serverRoot, 'contracts/sl4-gateway-coverage-matrix.json'), 'utf8')
    ) as { summary: Record<string, number> };

    expect(matrix.summary.secretColumnExposureCount).toBe(0);
    expect(matrix.summary.totalPublicTablesCovered).toBe(31);
    expect(matrix.summary.allowlistedRpcsCount).toBe(37);
    expect(REST_TABLE_REGISTRY).toHaveProperty('exam_recovery_grants');
    expect(REST_TABLE_REGISTRY.exam_recovery_grants!.disposition).toBe('DENIED_INTERNAL_ONLY');
    expect(RPC_REGISTRY).toHaveProperty('rpc_authorize_exam_recovery_grant');
    expect(SL6_ACX_CLIENT_CONTRACT.idempotencyRequiredForManualStaffMutations).toBe(true);
    expect(SL6_ACX_CLIENT_CONTRACT.missingIdempotencyErrorCode).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(SL6_ACX_CLIENT_CONTRACT.missingIdempotencyHttpStatus).toBe(428);
    expect(DENIED_RPCS).toHaveProperty('rpc_claim_operational_action_idempotency');
    expect(DENIED_RPCS).toHaveProperty('rpc_finalize_operational_action_idempotency');
    expect(DENIED_RPCS).toHaveProperty('_merge_answer_payload_detailed');

    for (const tbl of rtc.tables) {
      const tName = tbl.tableName ?? tbl.name ?? '';
      expect(REST_TABLE_REGISTRY[tName], `Unmapped table ${tName}`).toBeDefined();
    }

    for (const rpc of arc.rpcs) {
      const inAllowlist = Object.prototype.hasOwnProperty.call(RPC_REGISTRY, rpc.name);
      const inDenylist = Object.prototype.hasOwnProperty.call(DENIED_RPCS, rpc.name);
      expect(inAllowlist || inDenylist, `Unmapped RPC ${rpc.name}`).toBe(true);
      if (rpc.classification === 'EDGE_FUNCTION_ONLY_RPC') {
        expect(inAllowlist).toBe(false);
        expect(inDenylist).toBe(true);
      } else {
        expect(inAllowlist).toBe(true);
      }
    }

    // Never leak kunci_jawaban or active_token_hash in REST read columns for ANY role
    for (const spec of Object.values(REST_TABLE_REGISTRY)) {
      for (const [role, cols] of Object.entries(spec.readColumnsByRole)) {
        for (const col of cols) {
          expect(GLOBAL_NEVER_READ_COLUMNS.has(col), `${spec.tableName}.${col} leaked for ${role}`).toBe(false);
        }
      }
    }
    expect(REST_TABLE_REGISTRY.exam_sessions!.readColumnsByRole.SISWA).toEqual([]);
    expect(REST_TABLE_REGISTRY.exam_sessions!.readColumnsByRole.GURU).not.toContain('token');
    expect(REST_TABLE_REGISTRY.questions!.readColumnsByRole.ADMIN).not.toContain('kunci_jawaban');
    expect(REST_TABLE_REGISTRY.violation_states!.readColumnsByRole.ADMIN).not.toContain('active_token_hash');
  });

  it('enforces REST column allowlists, rejects SQLi/wildcards/embeds, handles Prefer: count=exact & on_conflict, and protects school_settings', async () => {
    const tokens = {
      'tok-admin': makeAuthCtx('ADMIN'),
      'tok-guru': makeAuthCtx('GURU'),
      'tok-siswa': makeAuthCtx('SISWA'),
    };
    const { pool, authService, recordedQueries } = createMockHarness(tokens);
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // Unauthenticated blocked first
    const unauth = await app.inject({ method: 'GET', url: '/api/database/records/questions' });
    expect(unauth.statusCode).toBe(401);

    // Student cannot read questions.kunci_jawaban or select * or embed relation
    const starReq = await app.inject({
      method: 'GET',
      url: '/api/database/records/questions?select=*',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(starReq.statusCode).toBe(403);
    expect(starReq.json().code).toBe('WILDCARD_SELECT_FORBIDDEN');

    const kunciReq = await app.inject({
      method: 'GET',
      url: '/api/database/records/questions?select=id,kunci_jawaban',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(kunciReq.statusCode).toBe(403);
    expect(kunciReq.json().code).toBe('FORBIDDEN_COLUMN');

    const embedReq = await app.inject({
      method: 'GET',
      url: '/api/database/records/exam_attempts?select=id,students(nama)',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(embedReq.statusCode).toBe(400);
    expect(embedReq.json().code).toBe('EMBED_SELECT_FORBIDDEN');

    // Protected internal tables rejected
    for (const internalTbl of ['auth_rate_limits', 'realtime_event_outbox', 'unknown_table']) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/database/records/${internalTbl}`,
        headers: { authorization: 'Bearer tok-admin' },
      });
      expect(r.statusCode).toBe(403);
    }

    // school_settings protected keys blocked on write AND filtered out on GET
    const setRes = await app.inject({
      method: 'GET',
      url: '/api/database/records/school_settings',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(setRes.statusCode).toBe(200);
    expect(recordedQueries.at(-1)!.sql).toContain("key NOT LIKE 'auth\\_%'");

    const badSettingWrite = await app.inject({
      method: 'POST',
      url: '/api/database/records/school_settings',
      headers: { authorization: 'Bearer tok-admin', 'x-action-confirmed': 'true' },
      payload: { key: 'exam_media_storage_enabled', value: 'true' },
    });
    expect(badSettingWrite.statusCode).toBe(403);
    expect(badSettingWrite.json().code).toBe('PROTECTED_SETTING_KEY');

    // Unfiltered PATCH / DELETE rejected
    const unfiltPatch = await app.inject({
      method: 'PATCH',
      url: '/api/database/records/question_packages',
      headers: { authorization: 'Bearer tok-admin' },
      payload: { status: 'AKTIF' },
    });
    expect(unfiltPatch.statusCode).toBe(400);
    expect(unfiltPatch.json().code).toBe('UNFILTERED_MUTATION_FORBIDDEN');

    // Prefer: count=exact sets Content-Range + parameterized WHERE
    const countRes = await app.inject({
      method: 'GET',
      url: '/api/database/records/questions?paket_id=eq.MTK-10&limit=10&offset=0',
      headers: { authorization: 'Bearer tok-guru', prefer: 'count=exact' },
    });
    expect(countRes.statusCode).toBe(200);
    expect(countRes.headers['content-range']).toBe('0-0/42');
    expect(recordedQueries.at(-1)!.sql).toContain('FROM public."questions" WHERE "paket_id" = $1');
    expect(recordedQueries.at(-1)!.sql).not.toContain('kunci_jawaban');

    // Allowed on_conflict upsert on questions strips kunci_jawaban from RETURNING
    const upsertRes = await app.inject({
      method: 'POST',
      url: '/api/database/records/questions?on_conflict=paket_id,id_soal',
      headers: {
        authorization: 'Bearer tok-guru',
        prefer: 'resolution=merge-duplicates',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-upsert-q-1',
      },
      payload: [
        {
          package_id: crypto.randomUUID(),
          paket_id: 'MTK-10',
          id_soal: 'SOAL-001',
          jenis_soal: 'PG',
          pertanyaan_html: '<p>2+2?</p>',
          kunci_jawaban: 'A',
          poin: 1,
        },
      ],
    });
    expect(upsertRes.statusCode).toBe(201);
    const insQuery = recordedQueries.find((q) => q.sql.startsWith('INSERT INTO public."questions"'));
    expect(insQuery).toBeDefined();
    expect(insQuery!.sql).toContain('ON CONFLICT ("paket_id", "id_soal") DO UPDATE SET');
    expect(insQuery!.sql.split('RETURNING ')[1]).not.toContain('kunci_jawaban');
  });

  it('enforces static RPC allowlist/denylist, 250-item cap, role checks, and 403/429 proctor token commit-before-error', async () => {
    const tokens = {
      'tok-admin': makeAuthCtx('ADMIN'),
      'tok-siswa': makeAuthCtx('SISWA'),
      'tok-pengawas': makeAuthCtx('PENGAWAS'),
      'tok-must-chg': makeAuthCtx('SISWA', { mustChangePassword: true }),
    };

    const { pool, authService } = createMockHarness(tokens, { proctorRedeemBehavior: 'EXHAUSTED' });
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // Denied EDGE_FUNCTION_ONLY / INTERNAL RPCs return 403 FORBIDDEN_RPC
    for (const blockedRpc of [
      'rpc_prepare_login_attempt',
      'rpc_service_bootstrap_first_admin',
      'rpc_record_operational_action_audit',
      'assert_official_jwt_env',
      'rpc_nonexistent_hack',
    ]) {
      const r = await app.inject({
        method: 'POST',
        url: `/api/database/rpc/${blockedRpc}`,
        headers: { authorization: 'Bearer tok-admin' },
        payload: {},
      });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe('FORBIDDEN_RPC');
    }

    // mustChangePassword user only allowed on auth context / server time
    const blockedChg = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_get_student_official_schedule',
      headers: { authorization: 'Bearer tok-must-chg' },
      payload: {},
    });
    expect(blockedChg.statusCode).toBe(403);
    expect(blockedChg.json().code).toBe('PASSWORD_CHANGE_REQUIRED');

    const okAuthCtx = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_get_my_auth_context',
      headers: { authorization: 'Bearer tok-must-chg' },
      payload: {},
    });
    expect(okAuthCtx.statusCode).toBe(200);

    // Role enforcement: SISWA & PENGAWAS denied rpc_admin_list_questions
    for (const tok of ['tok-siswa', 'tok-pengawas']) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_admin_list_questions',
        headers: { authorization: `Bearer ${tok}` },
        payload: { p_paket_id: 'MTK-10' },
      });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe('FORBIDDEN_ROLE');
    }

    // >250 canonical answer items AND non-canonical `{ answer }` format rejected at gateway before DB execution
    const tooMany = Array.from({ length: 251 }, (_, i) => ({
      id_soal: `S-${i}`,
      answer_json: { type: 'PG', value: 'A' },
      legacy_answer: 'A',
      is_doubt: false,
      revision: 1,
      source: 'CLIENT_AUTOSAVE',
    }));
    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: { p_attempt_id: crypto.randomUUID(), p_answers: tooMany, p_heartbeat: true },
    });
    expect(batchRes.statusCode).toBe(400);
    expect(batchRes.json().code).toBe('INPUT_INVALID');

    const badAnswerShape = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_answers: [{ id_soal: 'S-1', answer: 'A', revision: 1 }],
      },
    });
    expect(badAnswerShape.statusCode).toBe(400);
    expect(badAnswerShape.json().code).toBe('INPUT_INVALID');

    const badReconcileShape = await app.inject({
      method: 'POST',
      url: '/api/exam/continuity/reconcile-answers',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        attempt_id: crypto.randomUUID(),
        answers: [{ id_soal: 'S-1', answer: 'A', revision: 1 }],
      },
    });
    expect(badReconcileShape.statusCode).toBe(400);
    expect(badReconcileShape.json().code).toBe('INPUT_INVALID');

    // Committed TOKEN_ATTEMPTS_EXHAUSTED maps cleanly to HTTP 429 on BOTH RPC gateway and exam endpoint
    const redeemRpcRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_redeem_proctor_token',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: { p_attempt_id: crypto.randomUUID(), p_token_code: '000000' },
    });
    expect(redeemRpcRes.statusCode).toBe(429);
    expect(redeemRpcRes.json().code).toBe('TOKEN_ATTEMPTS_EXHAUSTED');

    const redeemExamRes = await app.inject({
      method: 'POST',
      url: '/api/exam/proctor-token/redeem',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: { attempt_id: crypto.randomUUID(), token_code: '000000' },
    });
    expect(redeemExamRes.statusCode).toBe(429);
    expect(redeemExamRes.json().code).toBe('TOKEN_ATTEMPTS_EXHAUSTED');
  });

  it('rejects AC-03/DI-02 invasive surveillance payloads and preserves 0-penalty technical fault path', async () => {
    const tokens = { 'tok-siswa': makeAuthCtx('SISWA') };
    const { pool, authService } = createMockHarness(tokens);
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    for (const invasiveKey of ['camera_frame', 'screenshot_data', 'installed_apps_list', 'microphone_audio', 'gps_coordinates']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/exam/integrity/events',
        headers: { authorization: 'Bearer tok-siswa' },
        payload: {
          attempt_id: crypto.randomUUID(),
          event_uuid: crypto.randomUUID(),
          event_category: 'DEVICE_INTEGRITY',
          signal_code: 'DI_CHECK',
          client_type: 'ANDROID_APP',
          signals: { [invasiveKey]: 'sensitive-data' },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('INVASIVE_SURVEILLANCE_FORBIDDEN');
    }

    const okTechFault = await app.inject({
      method: 'POST',
      url: '/api/exam/integrity/events',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        attempt_id: crypto.randomUUID(),
        event_uuid: crypto.randomUUID(),
        event_category: 'NON_CHEATING_SIGNAL',
        signal_code: 'NETWORK_OFFLINE',
        client_type: 'WEB_BROWSER',
        signals: { reason: 'WIFI_DISCONNECT' },
      },
    });
    expect(okTechFault.statusCode).toBe(200);
    expect(okTechFault.json()).toMatchObject({
      penalty_applied: false,
      answers_preserved: true,
      server_verdict: 'ACCEPTED_NO_PENALTY',
    });
  });

  it('enforces Exam Continuity (ACTIVE / INACTIVE / UNKNOWN != INACTIVE) and ACX confirm/reauth/idempotency', async () => {
    const tokens = { 'tok-admin': makeAuthCtx('ADMIN') };
    const { pool, authService, continuityMode } = createMockHarness(tokens, {
      continuityBehavior: 'ACTIVE',
    });
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // ACTIVE state blocks destructive ops
    const stActive = await app.inject({
      method: 'GET',
      url: '/api/exam/continuity/status',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(stActive.statusCode).toBe(200);
    expect(stActive.json().continuityState).toBe('ACTIVE');
    expect(stActive.json().disruptiveOpsBlocked).toBe(true);

    const blockedArchive = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-arch-1',
      },
      payload: { p_reason: 'TEST_ARCHIVE' },
    });
    expect(blockedArchive.statusCode).toBe(409);
    expect(blockedArchive.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

    continuityMode.value = 'CONFLICTING_HEARTBEAT';
    const contradictory = await app.inject({
      method: 'GET',
      url: '/api/exam/continuity/status',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(contradictory.json()).toMatchObject({ continuityState: 'UNKNOWN', disruptiveOpsBlocked: true });
    const blockedUnderContradiction = await app.inject({
      method: 'DELETE',
      url: '/api/database/records/exam_sessions?sesi_id=eq.S1',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-del-conflicting-1',
      },
    });
    expect(blockedUnderContradiction.statusCode).toBe(409);
    expect(blockedUnderContradiction.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

    // DB timeout/failure returns UNKNOWN & ALSO blocks disruptive operations (UNKNOWN != INACTIVE)
    continuityMode.value = 'DB_ERROR';
    const stUnknown = await app.inject({
      method: 'GET',
      url: '/api/exam/continuity/status',
      headers: { authorization: 'Bearer tok-admin' },
    });
    expect(stUnknown.statusCode).toBe(200);
    expect(stUnknown.json().continuityState).toBe('UNKNOWN');
    expect(stUnknown.json().disruptiveOpsBlocked).toBe(true);

    const blockedUnderUnknown = await app.inject({
      method: 'DELETE',
      url: '/api/database/records/exam_sessions?sesi_id=eq.S1',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-del-unknown-1',
      },
    });
    expect(blockedUnderUnknown.statusCode).toBe(409);
    expect(blockedUnderUnknown.json().code).toBe('EXAM_CONTINUITY_BLOCKED');

    // INACTIVE state: missing X-Action-Confirmed returns 428 CONFIRMATION_REQUIRED on high-risk actions
    continuityMode.value = 'INACTIVE';
    const missingConfirm = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: { authorization: 'Bearer tok-admin' },
      payload: { p_reason: 'CLEAN' },
    });
    expect(missingConfirm.statusCode).toBe(428);
    expect(missingConfirm.json().code).toBe('CONFIRMATION_REQUIRED');

    // Wrong reauth password returns 403 REAUTH_FAILED
    const badReauth = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-arch-bad-reauth-1',
        'x-reauth-password': 'WRONG_PASS',
      },
      payload: { p_reason: 'CLEAN' },
    });
    expect(badReauth.statusCode).toBe(403);
    expect(badReauth.json().code).toBe('REAUTH_FAILED');

    // Valid confirm + reauth + idempotency key succeeds, replays cleanly, and rejects conflict payload
    const okExec = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-arch-ok-1',
      },
      payload: { p_reason: 'CLEAN_OK' },
    });
    expect(okExec.statusCode).toBe(200);

    const replayExec = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-arch-ok-1',
      },
      payload: { p_reason: 'CLEAN_OK' },
    });
    expect(replayExec.statusCode).toBe(200);
    expect(replayExec.json().idempotentReplay).toBe(true);

    const conflictExec = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_admin_archive_operational_exam_data',
      headers: {
        authorization: 'Bearer tok-admin',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-arch-ok-1',
      },
      payload: { p_reason: 'DIFFERENT_PAYLOAD' },
    });
    expect(conflictExec.statusCode).toBe(409);
    expect(conflictExec.json().code).toBe('IDEMPOTENCY_KEY_REUSE_CONFLICT');
  });

  it('F13/F14/F15: enforces ACX confirmation on ALL manual staff mutations, tx-boundary lockForMutation fencing, and F15 reconcile guards', async () => {
    const tokens = {
      'tok-admin': makeAuthCtx('ADMIN'),
      'tok-guru': makeAuthCtx('GURU'),
      'tok-pengawas': makeAuthCtx('PENGAWAS'),
      'tok-siswa': makeAuthCtx('SISWA'),
    };
    const {
      pool,
      authService,
      recordedQueries,
      lockForMutationCalls,
      fencedSessionIds,
      auditRecords,
    } = createMockHarness(tokens);
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // 1. F13: Ordinary manual staff mutations WITHOUT requiresReauth still REQUIRE explicit confirmation (428)
    const noConfirmRpc = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_issue_proctor_token',
      headers: { authorization: 'Bearer tok-pengawas' },
      payload: { p_attempt_id: crypto.randomUUID(), p_purpose: 'VIOLATION', p_ttl_minutes: 10 },
    });
    expect(noConfirmRpc.statusCode).toBe(428);
    expect(noConfirmRpc.json().code).toBe('CONFIRMATION_REQUIRED');

    const noConfirmRestPost = await app.inject({
      method: 'POST',
      url: '/api/database/records/questions',
      headers: { authorization: 'Bearer tok-guru' },
      payload: [
        {
          package_id: crypto.randomUUID(),
          paket_id: 'MTK-10',
          id_soal: 'SOAL-NEW',
          jenis_soal: 'PG',
          pertanyaan_html: '<p>Test</p>',
          kunci_jawaban: 'A',
          poin: 1,
        },
      ],
    });
    expect(noConfirmRestPost.statusCode).toBe(428);
    expect(noConfirmRestPost.json().code).toBe('CONFIRMATION_REQUIRED');

    const noConfirmRestPatch = await app.inject({
      method: 'PATCH',
      url: '/api/database/records/question_packages?paket_id=eq.MTK-10',
      headers: { authorization: 'Bearer tok-guru' },
      payload: { status: 'AKTIF' },
    });
    expect(noConfirmRestPatch.statusCode).toBe(428);
    expect(noConfirmRestPatch.json().code).toBe('CONFIRMATION_REQUIRED');
    expect(recordedQueries).toHaveLength(0);
    expect(auditRecords).toHaveLength(0);

    // Confirm via RPC `_confirm: true` succeeds and records truthful confirmedExplicitly = true
    const okConfirmedRpc = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_issue_proctor_token',
      headers: { authorization: 'Bearer tok-pengawas' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_purpose: 'VIOLATION',
        p_ttl_minutes: 10,
        _confirm: true,
        _idempotency_key: 'idem-issue-1',
      },
    });
    expect(okConfirmedRpc.statusCode).toBe(200);
    expect(auditRecords.at(-1)).toEqual({
      actionName: 'ISSUE_PROCTOR_TOKEN',
      targetResource: '/api/database/rpc/rpc_issue_proctor_token',
      confirmedExplicitly: true,
    });

    // Student read-only and autosave mutations continue to work WITHOUT staff confirmation headers
    const stuSaveOk = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_answers: [
          {
            id_soal: 'SOAL-001',
            answer_json: { type: 'PG', value: 'B' },
            legacy_answer: 'B',
            is_doubt: false,
            revision: 1,
            source: 'CLIENT_AUTOSAVE',
          },
        ],
      },
    });
    expect(stuSaveOk.statusCode).toBe(200);

    // Read-only GET / read RPC must NOT set lock_for_mutation: true, while ALL mutations MUST set lock_for_mutation: true
    lockForMutationCalls.length = 0;
    const readGet = await app.inject({
      method: 'GET',
      url: '/api/database/records/questions?paket_id=eq.MTK-10',
      headers: { authorization: 'Bearer tok-guru' },
    });
    expect(readGet.statusCode).toBe(200);
    const readRpc = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_get_server_time',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {},
    });
    expect(readRpc.statusCode).toBe(200);
    expect(lockForMutationCalls.length).toBeGreaterThanOrEqual(2);
    expect(lockForMutationCalls.every((c) => c.lockForMutation === false)).toBe(true);

    lockForMutationCalls.length = 0;
    await app.inject({
      method: 'POST',
      url: '/api/exam/continuity/reconcile-answers',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        attempt_id: crypto.randomUUID(),
        answers: [
          {
            id_soal: 'SOAL-001',
            answer_json: { type: 'PG', value: 'B' },
            legacy_answer: 'B',
            revision: 2,
          },
        ],
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/exam/integrity/events',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        attempt_id: crypto.randomUUID(),
        event_uuid: crypto.randomUUID(),
        event_category: 'NON_CHEATING_SIGNAL',
        signal_code: 'NETWORK_RECONNECT',
        client_type: 'WEB_BROWSER',
      },
    });
    expect(lockForMutationCalls.length).toBeGreaterThanOrEqual(2);
    expect(lockForMutationCalls.every((c) => c.lockForMutation === true)).toBe(true);

    // 2. F14: Fenced session rejected atomically inside mutation transaction BEFORE any SQL mutation runs
    const queriesBeforeFence = recordedQueries.length;
    fencedSessionIds.add(tokens['tok-siswa'].session.sessionId);
    const fencedStudentMutation = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_save_answer_batch',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_answers: [
          {
            id_soal: 'SOAL-001',
            answer_json: { type: 'PG', value: 'C' },
            legacy_answer: 'C',
            revision: 9,
          },
        ],
      },
    });
    expect(fencedStudentMutation.statusCode).toBe(401);
    expect(fencedStudentMutation.json().code).toBe('SESSION_FENCED_OR_REVOKED');
    expect(recordedQueries.length).toBe(queriesBeforeFence);

    // 3. F15: Staff blocked from answer editing via /api/exam/continuity/reconcile-answers & RPC
    for (const staffTok of ['tok-admin', 'tok-pengawas']) {
      const r1 = await app.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: `Bearer ${staffTok}`, 'x-action-confirmed': 'true' },
        payload: {
          attempt_id: crypto.randomUUID(),
          answers: [{ id_soal: 'SOAL-001', legacy_answer: 'A', revision: 10 }],
        },
      });
      expect(r1.statusCode).toBe(403);
      expect(r1.json().code).toBe('FORBIDDEN_ROLE');

      const r2 = await app.inject({
        method: 'POST',
        url: '/api/database/rpc/rpc_reconcile_supervised_answers',
        headers: { authorization: `Bearer ${staffTok}`, 'x-action-confirmed': 'true' },
        payload: {
          p_attempt_id: crypto.randomUUID(),
          p_answers: [{ id_soal: 'SOAL-001', legacy_answer: 'A', revision: 10 }],
        },
      });
      expect(r2.statusCode).toBe(403);
      expect(r2.json().code).toBe('FORBIDDEN_ROLE');
    }

    // Equal-revision conflict returned by PG maps cleanly to HTTP 409 EQUAL_REVISION_CONFLICT
    const { pool: conflictPool, authService: conflictAuth } = createMockHarness(
      { 'tok-siswa': tokens['tok-siswa'] },
      { reconcileBehavior: 'EQUAL_REVISION_CONFLICT' }
    );
    const conflictApp = buildApp({ config: unitConfig, pool: conflictPool, authService: conflictAuth, logger: false });
    apps.push(conflictApp);
    const conflictRes = await conflictApp.inject({
      method: 'POST',
      url: '/api/exam/continuity/reconcile-answers',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        attempt_id: crypto.randomUUID(),
        answers: [
          {
            id_soal: 'SOAL-001',
            answer_json: { type: 'PG', value: 'D' },
            legacy_answer: 'D',
            revision: 5,
          },
        ],
      },
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().code).toBe('EQUAL_REVISION_CONFLICT');
  });

  it('F19/F20: enforces mandatory Idempotency-Key on ALL manual staff mutations (428) and strict narrow recovery grants', async () => {
    const tokens = {
      'tok-admin': makeAuthCtx('ADMIN'),
      'tok-guru': makeAuthCtx('GURU'),
      'tok-pengawas': makeAuthCtx('PENGAWAS'),
      'tok-siswa': makeAuthCtx('SISWA'),
    };
    const { pool, authService, recordedQueries, auditRecords } = createMockHarness(tokens);
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // F20: Every MANUAL_STAFF_OPERATION WITH confirmation but WITHOUT Idempotency-Key rejects 428 BEFORE DB execution
    const missingIdemRestPost = await app.inject({
      method: 'POST',
      url: '/api/database/records/questions',
      headers: { authorization: 'Bearer tok-guru', 'x-action-confirmed': 'true' },
      payload: [
        {
          package_id: crypto.randomUUID(),
          paket_id: 'MTK-10',
          id_soal: 'SOAL-NO-IDEM',
          jenis_soal: 'PG',
          pertanyaan_html: '<p>F20</p>',
          kunci_jawaban: 'A',
          poin: 1,
        },
      ],
    });
    expect(missingIdemRestPost.statusCode).toBe(428);
    expect(missingIdemRestPost.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const missingIdemRestPatch = await app.inject({
      method: 'PATCH',
      url: '/api/database/records/question_packages?paket_id=eq.MTK-10',
      headers: { authorization: 'Bearer tok-guru', 'x-action-confirmed': 'true' },
      payload: { status: 'AKTIF' },
    });
    expect(missingIdemRestPatch.statusCode).toBe(428);
    expect(missingIdemRestPatch.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const missingIdemRestDel = await app.inject({
      method: 'DELETE',
      url: '/api/database/records/exam_sessions?sesi_id=eq.S1',
      headers: { authorization: 'Bearer tok-admin', 'x-action-confirmed': 'true' },
    });
    expect(missingIdemRestDel.statusCode).toBe(428);
    expect(missingIdemRestDel.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const missingIdemRpc = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_issue_proctor_token',
      headers: { authorization: 'Bearer tok-pengawas' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_purpose: 'VIOLATION',
        p_ttl_minutes: 10,
        _confirm: true,
        _idempotency_key: '   ',
      },
    });
    expect(missingIdemRpc.statusCode).toBe(428);
    expect(missingIdemRpc.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const missingIdemGrantRpc = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
      headers: { authorization: 'Bearer tok-pengawas', 'x-action-confirmed': 'true' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_transfer_id: crypto.randomUUID(),
        p_reason: 'Device crash',
      },
    });
    expect(missingIdemGrantRpc.statusCode).toBe(428);
    expect(missingIdemGrantRpc.json().code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(recordedQueries).toHaveLength(0);
    expect(auditRecords).toHaveLength(0);

    // Overlong Idempotency-Key rejected deterministically with 400 INPUT_INVALID
    const longIdemRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_issue_proctor_token',
      headers: {
        authorization: 'Bearer tok-pengawas',
        'x-action-confirmed': 'true',
        'idempotency-key': 'k'.repeat(129),
      },
      payload: { p_attempt_id: crypto.randomUUID(), p_purpose: 'VIOLATION' },
    });
    expect(longIdemRes.statusCode).toBe(400);
    expect(longIdemRes.json().code).toBe('INPUT_INVALID');

    // F19: Supervisor authorizes narrow recovery grant with confirm + idempotency key; SISWA forbidden
    const siswaGrantRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
      headers: { authorization: 'Bearer tok-siswa' },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_transfer_id: crypto.randomUUID(),
        p_reason: 'Self grant attempt',
      },
    });
    expect(siswaGrantRes.statusCode).toBe(403);
    expect(siswaGrantRes.json().code).toBe('FORBIDDEN_ROLE');

    const okGrantRes = await app.inject({
      method: 'POST',
      url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
      headers: {
        authorization: 'Bearer tok-pengawas',
        'x-action-confirmed': 'true',
        'idempotency-key': 'idem-grant-ok-1',
      },
      payload: {
        p_attempt_id: crypto.randomUUID(),
        p_transfer_id: crypto.randomUUID(),
        p_reason: 'Supervised tablet switch',
        p_ttl_minutes: 10,
      },
    });
    expect(okGrantRes.statusCode).toBe(200);
    expect(okGrantRes.json().granted).toBe(true);
    expect(okGrantRes.json().grant_id).toBeTypeOf('string');

    // F19 negative payload mappings across authorize + reconcile
    for (const [behavior, expectedStatus] of [
      ['CROSS_ATTEMPT_GRANT_FORBIDDEN', 403],
      ['GENERIC_TRANSFER_FORBIDDEN', 403],
      ['RECOVERY_GRANT_ALREADY_CONSUMED', 409],
    ] as const) {
      const { pool: errPool, authService: errAuth } = createMockHarness(
        { 'tok-siswa': tokens['tok-siswa'], 'tok-pengawas': tokens['tok-pengawas'] },
        {
          reconcileBehavior: behavior,
          ...(behavior !== 'RECOVERY_GRANT_ALREADY_CONSUMED' ? { authorizeGrantBehavior: behavior } : {}),
        }
      );
      const errApp = buildApp({ config: unitConfig, pool: errPool, authService: errAuth, logger: false });
      apps.push(errApp);

      const recErr = await errApp.inject({
        method: 'POST',
        url: '/api/exam/continuity/reconcile-answers',
        headers: { authorization: 'Bearer tok-siswa' },
        payload: {
          attempt_id: crypto.randomUUID(),
          recovery_grant_id: crypto.randomUUID(),
          answers: [
            {
              id_soal: 'SOAL-001',
              answer_json: { type: 'PG', value: 'A' },
              legacy_answer: 'A',
              revision: 6,
            },
          ],
        },
      });
      expect(recErr.statusCode).toBe(expectedStatus);
      expect(recErr.json().code).toBe(behavior);

      if (behavior !== 'RECOVERY_GRANT_ALREADY_CONSUMED') {
        const authErr = await errApp.inject({
          method: 'POST',
          url: '/api/database/rpc/rpc_authorize_exam_recovery_grant',
          headers: {
            authorization: 'Bearer tok-pengawas',
            'x-action-confirmed': 'true',
            'idempotency-key': `idem-grant-err-${behavior}`,
          },
          payload: {
            p_attempt_id: crypto.randomUUID(),
            p_transfer_id: crypto.randomUUID(),
            p_reason: 'Negative test',
          },
        });
        expect(authErr.statusCode).toBe(expectedStatus);
        expect(authErr.json().code).toBe(behavior);
      }
    }
  });

  it('enforces Delegated Simulation (DS) isolation across gateway, exam, and simulation sandbox routes', async () => {
    const tokens = {
      'tok-official-admin': makeAuthCtx('ADMIN', { accountEnv: 'OFFICIAL' }),
      'tok-sim-admin': makeAuthCtx('ADMIN', { accountEnv: 'SIMULATION' }),
    };
    const { pool, authService, recordedQueries } = createMockHarness(tokens);
    const app = buildApp({ config: unitConfig, pool, authService, logger: false });
    apps.push(app);

    // Simulation JWT blocked on official RPC, REST, and exam routes
    for (const reqSpec of [
      { method: 'POST' as const, url: '/api/database/rpc/rpc_get_server_time', payload: {} },
      { method: 'GET' as const, url: '/api/database/records/exam_periods' },
      { method: 'GET' as const, url: '/api/exam/continuity/status' },
    ]) {
      const r = await app.inject({
        ...reqSpec,
        headers: { authorization: 'Bearer tok-sim-admin' },
      });
      expect(r.statusCode).toBe(403);
      expect(['ENV_SCOPE_MISMATCH', 'SIMULATION_ISOLATION_VIOLATION']).toContain(r.json().code);
    }

    // Simulation headers with OFFICIAL token also fail-closed
    const hdrSim = await app.inject({
      method: 'GET',
      url: '/api/database/records/exam_periods',
      headers: { authorization: 'Bearer tok-official-admin', 'x-simulation-mode': 'true' },
    });
    expect(hdrSim.statusCode).toBe(403);
    expect(hdrSim.json().code).toBe('SIMULATION_ISOLATION_VIOLATION');

    // Simulation isolation status works for SIMULATION caller with zero official write risk
    const isoStatus = await app.inject({
      method: 'GET',
      url: '/api/simulation/isolation-status',
      headers: { authorization: 'Bearer tok-sim-admin' },
    });
    expect(isoStatus.statusCode).toBe(200);
    expect(isoStatus.json()).toMatchObject({
      isolated: true,
      simulationDatabaseName: 'mas_v4_simulation',
      officialWritesPermittedFromSimulation: false,
      crossDbRoutingBlocked: true,
      callerEnv: 'SIMULATION',
    });

    // Simulation sandbox preview denies direct official table target
    const badSandbox = await app.inject({
      method: 'POST',
      url: '/api/simulation/sandbox/preview',
      headers: { authorization: 'Bearer tok-official-admin' },
      payload: { target_action: 'PREVIEW_PACKET_METADATA', target_table: 'exam_attempts' },
    });
    expect(badSandbox.statusCode).toBe(403);
    expect(badSandbox.json().code).toBe('SIMULATION_ISOLATION_VIOLATION');
    expect(recordedQueries).toHaveLength(0);
  });
});
