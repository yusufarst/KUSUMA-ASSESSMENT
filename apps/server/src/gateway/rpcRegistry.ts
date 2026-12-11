import { z } from 'zod';
import type { ApprovedAppRole } from '../auth/types.js';
import type { AcxPolicy } from './acxGuard.js';

export type RpcReturnMode = 'jsonb' | 'rows';

export interface RpcParamBinding {
  readonly name: string;
  readonly pgCast: 'text' | 'uuid' | 'int' | 'bigint' | 'boolean' | 'timestamptz' | 'date' | 'jsonb' | 'text[]';
  readonly hasDefault: boolean;
  readonly defaultValue?: unknown;
  readonly omitWhenAbsent?: boolean;
}

export interface RpcContractSpec {
  readonly rpcName: string;
  readonly allowedRoles: readonly ApprovedAppRole[];
  readonly allowMustChangePassword: boolean;
  readonly isMutation: boolean;
  readonly returnMode: RpcReturnMode;
  readonly statementTimeoutMs: number;
  readonly paramsOrder: readonly RpcParamBinding[];
  readonly paramsSchema: z.ZodType<Record<string, unknown>>;
  readonly resolveAcxPolicy: (parsedParams: Record<string, unknown>) => AcxPolicy;
  readonly extractTargetId?: (parsedParams: Record<string, unknown>) => string | undefined;
  readonly extractAffectedCount?: (parsedParams: Record<string, unknown>) => number;
  readonly sanitizeForAudit?: (parsedParams: Record<string, unknown>, rawResult: unknown) => Record<string, unknown>;
}

export interface DeniedRpcEntry {
  readonly rpcName: string;
  readonly category:
    | 'EDGE_FUNCTION_ONLY'
    | 'INTERNAL_ONLY'
    | 'SL5_MEDIA_ONLY'
    | 'SL5_REALTIME_ONLY'
    | 'SL5_LCR_ONLY'
    | 'SL5_SCORING_ONLY';
  readonly reason: string;
}

const UUID_STRING = z.string().trim().uuid();
const nonEmptyText = (maxLen = 256) => z.string().trim().min(1).max(maxLen);
const optNullableText = (maxLen = 512) => z.string().max(maxLen).nullable().optional();
const optNullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable().optional();
const optNullableBool = () => z.boolean().nullable().optional();

export const canonicalAnswerItemSchema = z
  .object({
    id_soal: z.string().trim().min(1).max(128),
    answer_json: z.record(z.string().max(64), z.unknown()).optional(),
    legacy_answer: z.string().max(2048).optional(),
    is_doubt: z.boolean().optional(),
    revision: z.number().int().min(1).max(10_000_000).optional(),
    source: z
      .enum(['CLIENT_AUTOSAVE', 'BEACON_FLUSH', 'FINAL_SUBMIT', 'VIOLATION_MERGE', 'IMPORT_MIGRATION'])
      .optional(),
  })
  .strict()
  .refine(
    (item) => item.answer_json !== undefined || item.legacy_answer !== undefined,
    { message: 'Item jawaban wajib menyertakan answer_json atau legacy_answer (kontrak kanonik RpcAnswerBatchItem).' }
  );

export const canonicalAnswerArraySchema = z.array(canonicalAnswerItemSchema).max(250);
const answerArraySchema = canonicalAnswerArraySchema;

const SENSITIVE_AUDIT_KEYS = new Set([
  'password',
  'password_hash',
  'initial_password',
  'current_password',
  'new_password',
  'reauth_password',
  'accessToken',
  'refreshToken',
  'refresh_token',
  'transferTicket',
  'transfer_ticket',
  'kunci_jawaban',
  'active_token_hash',
  'token_code',
  'secret',
  'qr_payload',
  'p_qr_payload',
  'active_qr_hash',
  'new_token',
  'p_new_token',
]);

function stripSensitiveKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 5 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => stripSensitiveKeysDeep(item, depth + 1));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (SENSITIVE_AUDIT_KEYS.has(k)) continue;
    out[k] = stripSensitiveKeysDeep(v, depth + 1);
  }
  return out;
}

export function sanitizeRpcAuditSummary(
  spec: RpcContractSpec,
  parsedParams: Record<string, unknown>,
  rawResult: unknown
): Record<string, unknown> {
  if (spec.sanitizeForAudit) {
    return stripSensitiveKeysDeep(spec.sanitizeForAudit(parsedParams, rawResult)) as Record<string, unknown>;
  }
  if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    return stripSensitiveKeysDeep(rawResult) as Record<string, unknown>;
  }
  return {
    rpcName: spec.rpcName,
    rowCount: Array.isArray(rawResult) ? rawResult.length : 1,
  };
}

function staticAcx(policy: AcxPolicy): () => AcxPolicy {
  return () => policy;
}

function readOnlyPolicy(actionName: string): () => AcxPolicy {
  return () => ({
    actionName,
    requiresConfirmationForStaff: false,
    requiresReauth: false,
    blockedDuringActiveExam: false,
  });
}

function reqParam(name: string, pgCast: RpcParamBinding['pgCast']): RpcParamBinding {
  return { name, pgCast, hasDefault: false };
}

function optParam(name: string, pgCast: RpcParamBinding['pgCast'], defaultValue: unknown): RpcParamBinding {
  return { name, pgCast, hasDefault: true, defaultValue };
}

const selectedExamPeriod = { ...optParam('p_period_id', 'text', null), omitWhenAbsent: true };
const selectedExamPeriodSchema = z.string().regex(/^[A-Z0-9._-]{3,64}$/).nullable().optional();

function rpcBindings(spec: RpcContractSpec, parsedParams: Record<string, unknown>) {
  const trailing = spec.paramsOrder.at(-1);
  return trailing?.omitWhenAbsent && parsedParams[trailing.name] == null ? spec.paramsOrder.slice(0, -1) : spec.paramsOrder;
}

export function buildRpcSql(spec: RpcContractSpec, parsedParams: Record<string, unknown> = {}): string {
  const placeholders = rpcBindings(spec, parsedParams).map((p, idx) => `$${idx + 1}::${p.pgCast}`).join(', ');
  if (spec.returnMode === 'rows') {
    return `SELECT * FROM public.${spec.rpcName}(${placeholders});`;
  }
  return `SELECT public.${spec.rpcName}(${placeholders}) AS result;`;
}

export function buildRpcParamValues(
  spec: RpcContractSpec,
  parsedParams: Record<string, unknown>
): unknown[] {
  return rpcBindings(spec, parsedParams).map((binding) => {
    const hasOwn =
      Object.prototype.hasOwnProperty.call(parsedParams, binding.name) &&
      parsedParams[binding.name] !== undefined;
    const rawVal = hasOwn ? parsedParams[binding.name] : binding.defaultValue;
    if (rawVal === undefined || rawVal === null) {
      return null;
    }
    if (binding.pgCast === 'jsonb') {
      return JSON.stringify(rawVal);
    }
    return rawVal;
  });
}

const ADMIN_GURU: readonly ApprovedAppRole[] = ['ADMIN', 'GURU'];
const ADMIN_PENGAWAS: readonly ApprovedAppRole[] = ['ADMIN', 'PENGAWAS'];
const ADMIN_ONLY: readonly ApprovedAppRole[] = ['ADMIN'];
const SISWA_ONLY: readonly ApprovedAppRole[] = ['SISWA'];
const ALL_ROLES: readonly ApprovedAppRole[] = ['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'];
const STAFF_ROLES: readonly ApprovedAppRole[] = ['ADMIN', 'PENGAWAS', 'GURU'];

export const RPC_REGISTRY: Readonly<Record<string, RpcContractSpec>> = Object.freeze({
  // 1-3: Auth Context, Time & Role Switch
  rpc_get_my_auth_context: {
    rpcName: 'rpc_get_my_auth_context',
    allowedRoles: ALL_ROLES,
    allowMustChangePassword: true,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [],
    paramsSchema: z.object({}).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_MY_AUTH_CONTEXT'),
  },

  rpc_get_server_time: {
    rpcName: 'rpc_get_server_time',
    allowedRoles: ALL_ROLES,
    allowMustChangePassword: true,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [],
    paramsSchema: z.object({}).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_SERVER_TIME'),
  },

  rpc_switch_my_staff_role: {
    rpcName: 'rpc_switch_my_staff_role',
    allowedRoles: ['GURU', 'PENGAWAS'],
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_target_role', 'text')],
    paramsSchema: z
      .object({
        p_target_role: z
          .string()
          .trim()
          .transform((v) => v.toUpperCase())
          .refine((v) => v === 'GURU' || v === 'PENGAWAS', {
            message: 'Peran target harus GURU atau PENGAWAS.',
          }),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'SWITCH_STAFF_ROLE',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
  },

  // 4-15: Student Official & Practice Exam Lifecycle
  rpc_get_student_official_schedule: {
    rpcName: 'rpc_get_student_official_schedule',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [],
    paramsSchema: z.object({}).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_STUDENT_OFFICIAL_SCHEDULE'),
  },

  rpc_resolve_student_session_token: {
    rpcName: 'rpc_resolve_student_session_token',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_session_token', 'text')],
    paramsSchema: z
      .object({
        p_session_token: nonEmptyText(64),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_RESOLVE_STUDENT_SESSION_TOKEN'),
  },

  rpc_start_official_exam: {
    rpcName: 'rpc_start_official_exam',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_paket_id', 'text'),
      reqParam('p_session_token', 'text'),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_identity_confirmed', 'boolean', false),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_paket_id: nonEmptyText(128),
        p_session_token: nonEmptyText(64),
        p_continuity_nonce: optNullableText(128),
        p_identity_confirmed: optNullableBool(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_START_OFFICIAL_EXAM'),
  },

  rpc_resume_official_exam: {
    rpcName: 'rpc_resume_official_exam',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_paket_id', 'text'),
      reqParam('p_continuity_nonce', 'text'),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_paket_id: nonEmptyText(128),
        p_continuity_nonce: nonEmptyText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_RESUME_OFFICIAL_EXAM'),
  },

  rpc_start_practice_exam: {
    rpcName: 'rpc_start_practice_exam',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [reqParam('p_paket_id', 'text')],
    paramsSchema: z
      .object({
        p_paket_id: nonEmptyText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_START_PRACTICE_EXAM'),
  },

  rpc_get_attempt_questions: {
    rpcName: 'rpc_get_attempt_questions',
    allowedRoles: ['SISWA', 'ADMIN'],
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_ATTEMPT_QUESTIONS'),
  },

  rpc_get_attempt_state: {
    rpcName: 'rpc_get_attempt_state',
    allowedRoles: ['SISWA', 'PENGAWAS', 'ADMIN'],
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_ATTEMPT_STATE'),
  },

  rpc_save_answer_batch: {
    rpcName: 'rpc_save_answer_batch',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_answers', 'jsonb'),
      optParam('p_heartbeat', 'boolean', true),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_operation_id', 'uuid', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_answers: answerArraySchema,
        p_heartbeat: optNullableBool(),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_operation_id: UUID_STRING.nullable().optional(),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SAVE_ANSWER_BATCH'),
  },

  rpc_claim_exam_writer_lease: {
    rpcName: 'rpc_claim_exam_writer_lease',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_tab_id', 'text'),
      reqParam('p_continuity_nonce', 'text'),
      reqParam('p_expected_reset_count', 'int'),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_force_takeover', 'boolean', false),
      optParam('p_device_id', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_tab_id: nonEmptyText(128),
        p_continuity_nonce: nonEmptyText(128),
        p_expected_reset_count: z.number().int().min(0).max(1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_force_takeover: optNullableBool(),
        p_device_id: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_CLAIM_EXAM_WRITER_LEASE'),
  },

  rpc_report_violation_pending: {
    rpcName: 'rpc_report_violation_pending',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_reason', 'text'),
      optParam('p_grace_seconds', 'int', 25),
      optParam('p_event_uuid', 'uuid', null),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_reason: nonEmptyText(512),
        p_grace_seconds: optNullableInt(5, 60),
        p_event_uuid: UUID_STRING.nullable().optional(),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_REPORT_VIOLATION_PENDING'),
  },

  rpc_release_violation_grace: {
    rpcName: 'rpc_release_violation_grace',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_incident_id', 'uuid', null),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_incident_id: UUID_STRING.nullable().optional(),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_RELEASE_VIOLATION_GRACE'),
  },

  rpc_finalize_violation_grace: {
    rpcName: 'rpc_finalize_violation_grace',
    allowedRoles: ['SISWA', 'PENGAWAS', 'ADMIN'],
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_reason', 'text', null),
      optParam('p_final_answers', 'jsonb', []),
      optParam('p_incident_id', 'uuid', null),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_reason: optNullableText(512),
        p_final_answers: answerArraySchema.nullable().optional(),
        p_incident_id: UUID_STRING.nullable().optional(),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'FINALIZE_VIOLATION_GRACE',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_redeem_proctor_token: {
    rpcName: 'rpc_redeem_proctor_token',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_token_code', 'text'),
      optParam('p_new_continuity_nonce', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_token_code: nonEmptyText(16),
        p_new_continuity_nonce: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_REDEEM_PROCTOR_TOKEN'),
  },

  rpc_submit_exam_attempt: {
    rpcName: 'rpc_submit_exam_attempt',
    allowedRoles: ['SISWA', 'ADMIN'],
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_final_answers', 'jsonb', []),
      optParam('p_status', 'text', 'SELESAI'),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_operation_id', 'uuid', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_final_answers: answerArraySchema.nullable().optional(),
        p_status: optNullableText(32),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_operation_id: UUID_STRING.nullable().optional(),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'SUBMIT_EXAM_ATTEMPT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  // 16-20: Realtime & Proctor Supervision
  rpc_fetch_realtime_events: {
    rpcName: 'rpc_fetch_realtime_events',
    allowedRoles: ['ADMIN', 'PENGAWAS', 'SISWA'],
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [
      reqParam('p_channel_name', 'text'),
      optParam('p_after_id', 'bigint', 0),
      optParam('p_limit', 'int', 50),
    ],
    paramsSchema: z
      .object({
        p_channel_name: nonEmptyText(128),
        p_after_id: z.number().int().min(0).nullable().optional(),
        p_limit: optNullableInt(1, 200),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_FETCH_REALTIME_EVENTS'),
  },

  rpc_get_proctor_room_snapshot: {
    rpcName: 'rpc_get_proctor_room_snapshot',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_sesi_id', 'text'), reqParam('p_ruang_id', 'text')],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_PROCTOR_ROOM_SNAPSHOT'),
  },

  rpc_get_admin_monitoring_snapshot: {
    rpcName: 'rpc_get_admin_monitoring_snapshot',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      optParam('p_sesi_id', 'text', null),
      optParam('p_physical_room_id', 'text', null),
      optParam('p_ruang_id', 'text', null),
      optParam('p_status_filter', 'text', 'ALL'),
      optParam('p_search', 'text', null),
      optParam('p_limit', 'int', 100),
      optParam('p_offset', 'int', 0),
      selectedExamPeriod,
    ],
    paramsSchema: z
      .object({
        p_sesi_id: optNullableText(128),
        p_physical_room_id: optNullableText(128),
        p_ruang_id: optNullableText(128),
        p_status_filter: optNullableText(64),
        p_search: optNullableText(128),
        p_limit: optNullableInt(1, 250),
        p_offset: optNullableInt(0, 100_000),
        p_period_id: selectedExamPeriodSchema,
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_ADMIN_MONITORING_SNAPSHOT'),
  },

  rpc_get_attempt_violation_history: {
    rpcName: 'rpc_get_attempt_violation_history',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_limit', 'int', 50),
      optParam('p_offset', 'int', 0),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_limit: optNullableInt(1, 200),
        p_offset: optNullableInt(0, 100_000),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_ATTEMPT_VIOLATION_HISTORY'),
  },

  rpc_authorize_exam_recovery_grant: {
    rpcName: 'rpc_authorize_exam_recovery_grant',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_transfer_id', 'uuid'),
      reqParam('p_reason', 'text'),
      optParam('p_ttl_minutes', 'int', 30),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_transfer_id: UUID_STRING,
        p_reason: nonEmptyText(256),
        p_ttl_minutes: optNullableInt(1, 120),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'AUTHORIZE_EXAM_RECOVERY_GRANT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_issue_proctor_token: {
    rpcName: 'rpc_issue_proctor_token',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_purpose', 'text'),
      optParam('p_ttl_minutes', 'int', 10),
      optParam('p_reason_code', 'text', null),
      optParam('p_reason_note', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_purpose: z
          .string()
          .trim()
          .transform((v) => v.toUpperCase())
          .refine((v) => v === 'VIOLATION' || v === 'REENTRY', {
            message: 'Tujuan token harus VIOLATION atau REENTRY.',
          }),
        p_ttl_minutes: optNullableInt(1, 120),
        p_reason_code: optNullableText(64),
        p_reason_note: optNullableText(512),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ISSUE_PROCTOR_TOKEN',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
    sanitizeForAudit: (_p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      return {
        attempt_id: obj.attempt_id ?? null,
        purpose: obj.purpose ?? null,
        expires_at: obj.expires_at ?? null,
        max_token_attempts: obj.max_token_attempts ?? 5,
      };
    },
  },

  rpc_reset_participant_attempt: {
    rpcName: 'rpc_reset_participant_attempt',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_reason', 'text', 'RESET_PENGAWAS'),
      optParam('p_allow_reset_completed', 'boolean', false),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_reason: optNullableText(512),
        p_allow_reset_completed: optNullableBool(),
      })
      .strict(),
    resolveAcxPolicy: (p) => ({
      actionName:
        p.p_allow_reset_completed === true ? 'RESET_COMPLETED_ATTEMPT' : 'RESET_PARTICIPANT_ATTEMPT',
      requiresConfirmationForStaff: true,
      requiresReauth: p.p_allow_reset_completed === true,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_stop_participant_attempt: {
    rpcName: 'rpc_stop_participant_attempt',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid'), optParam('p_reason', 'text', 'DIHENTIKAN_PENGAWAS')],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_reason: optNullableText(512),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STOP_PARTICIPANT_ATTEMPT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  // 21-31: Admin Readiness, Question Bank, Placement & Operations
  rpc_admin_exam_readiness: {
    rpcName: 'rpc_admin_exam_readiness',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [optParam('p_period_id', 'text', null)],
    paramsSchema: z
      .object({
        p_period_id: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_EXAM_READINESS'),
  },

  rpc_teacher_exam_workspace: {
    rpcName: 'rpc_teacher_exam_workspace',
    allowedRoles: ['GURU'],
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [optParam('p_period_id', 'text', null), optParam('p_offset', 'int', 0)],
    paramsSchema: z.object({ p_period_id: optNullableText(64), p_offset: optNullableInt(0, 50_000) }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_TEACHER_EXAM_WORKSPACE'),
  },

  rpc_admin_exam_device_context: {
    rpcName: 'rpc_admin_exam_device_context',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [reqParam('p_target_user_id', 'uuid')],
    paramsSchema: z.object({ p_target_user_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_EXAM_DEVICE_CONTEXT'),
  },

  rpc_admin_exam_readiness_summary: {
    rpcName: 'rpc_admin_exam_readiness_summary',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [optParam('p_period_id', 'text', null)],
    paramsSchema: z.object({ p_period_id: optNullableText(128) }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_EXAM_READINESS_SUMMARY'),
  },

  rpc_admin_list_exam_session_summaries: {
    rpcName: 'rpc_admin_list_exam_session_summaries',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [optParam('p_period_id', 'text', null), optParam('p_search', 'text', null), optParam('p_status', 'text', null)],
    paramsSchema: z.object({
      p_period_id: optNullableText(128),
      p_search: optNullableText(128),
      p_status: z.enum(['DRAFT', 'AKTIF', 'NONAKTIF', 'SELESAI']).nullish(),
    }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_LIST_EXAM_SESSION_SUMMARIES'),
  },

  rpc_admin_list_participants: {
    rpcName: 'rpc_admin_list_participants',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      optParam('p_sesi_id', 'text', 'ALL'),
      optParam('p_physical_room_id', 'text', 'ALL'),
      optParam('p_ruang_id', 'text', 'ALL'),
      optParam('p_kelas', 'text', 'ALL'),
      optParam('p_search', 'text', ''),
      optParam('p_page', 'int', 1),
      optParam('p_page_size', 'int', 20),
      selectedExamPeriod,
    ],
    paramsSchema: z
      .object({
        p_sesi_id: optNullableText(128),
        p_physical_room_id: optNullableText(128),
        p_ruang_id: optNullableText(128),
        p_kelas: optNullableText(64),
        p_search: optNullableText(128),
        p_page: optNullableInt(1, 10_000),
        p_page_size: optNullableInt(1, 200),
        p_period_id: selectedExamPeriodSchema,
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_LIST_PARTICIPANTS'),
  },

  rpc_admin_list_questions: {
    rpcName: 'rpc_admin_list_questions',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'rows',
    statementTimeoutMs: 10_000,
    paramsOrder: [optParam('p_paket_id', 'text', null)],
    paramsSchema: z
      .object({
        p_paket_id: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_LIST_QUESTIONS'),
  },

  rpc_package_attempt_summary: {
    rpcName: 'rpc_package_attempt_summary',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'rows',
    statementTimeoutMs: 8_000,
    paramsOrder: [optParam('p_paket_ids', 'text[]', null)],
    paramsSchema: z
      .object({
        p_paket_ids: z.array(nonEmptyText(128)).max(500).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_PACKAGE_ATTEMPT_SUMMARY'),
  },

  rpc_list_package_question_counts: {
    rpcName: 'rpc_list_package_question_counts',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'rows',
    statementTimeoutMs: 8_000,
    paramsOrder: [optParam('p_paket_ids', 'text[]', null)],
    paramsSchema: z
      .object({
        p_paket_ids: z.array(nonEmptyText(128)).max(500).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_LIST_PACKAGE_QUESTION_COUNTS'),
  },

  rpc_admin_move_student_stable_placement: {
    rpcName: 'rpc_admin_move_student_stable_placement',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [
      reqParam('p_student_ids', 'text[]'),
      reqParam('p_target_ruang_id', 'text'),
      optParam('p_only_future_sessions', 'boolean', true),
      optParam('p_allow_overcapacity', 'boolean', false),
      selectedExamPeriod,
    ],
    paramsSchema: z
      .object({
        p_student_ids: z.array(nonEmptyText(128)).min(1).max(500),
        p_target_ruang_id: nonEmptyText(128),
        p_only_future_sessions: optNullableBool(),
        p_allow_overcapacity: optNullableBool(),
        p_period_id: selectedExamPeriodSchema,
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_MOVE_STUDENT_STABLE_PLACEMENT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_target_ruang_id ?? ''),
    extractAffectedCount: (p) => (Array.isArray(p.p_student_ids) ? p.p_student_ids.length : 1),
  },

  rpc_admin_set_admin_account_status: {
    rpcName: 'rpc_admin_set_admin_account_status',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_target_user_id', 'uuid'), reqParam('p_active', 'boolean')],
    paramsSchema: z
      .object({
        p_target_user_id: UUID_STRING,
        p_active: z.boolean(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_ADMIN_ACCOUNT_STATUS',
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_target_user_id ?? ''),
  },

  rpc_admin_set_staff_capabilities: {
    rpcName: 'rpc_admin_set_staff_capabilities',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_id_pengawas', 'text'),
      reqParam('p_is_teacher', 'boolean'),
      reqParam('p_is_proctor', 'boolean'),
      optParam('p_assigned_mapel', 'text[]', null),
      optParam('p_staff_nip', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_id_pengawas: nonEmptyText(128),
        p_is_teacher: z.boolean(),
        p_is_proctor: z.boolean(),
        p_assigned_mapel: z.array(nonEmptyText(128)).max(100).nullable().optional(),
        p_staff_nip: optNullableText(64),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_STAFF_CAPABILITIES',
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_id_pengawas ?? ''),
  },

  rpc_admin_update_exam_participant: {
    rpcName: 'rpc_admin_update_exam_participant',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_peserta_id', 'text'),
      reqParam('p_target_sesi_id', 'text'),
      reqParam('p_target_ruang_id', 'text'),
      optParam('p_target_paket_id', 'text', null),
      optParam('p_target_status', 'text', 'AKTIF'),
      optParam('p_reason', 'text', null),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_peserta_id: nonEmptyText(128),
        p_target_sesi_id: nonEmptyText(128),
        p_target_ruang_id: nonEmptyText(128),
        p_target_paket_id: optNullableText(128),
        p_target_status: optNullableText(32),
        p_reason: optNullableText(512),
        p_expected_updated_at: optNullableText(64),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_UPDATE_EXAM_PARTICIPANT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_peserta_id ?? ''),
  },

  rpc_admin_update_physical_room: {
    rpcName: 'rpc_admin_update_physical_room',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_physical_room_id', 'text'),
      optParam('p_nama_ruang_fisik', 'text', null),
      optParam('p_kapasitas_fisik', 'int', null),
      optParam('p_kapasitas_status', 'text', 'ADMIN_VERIFIED'),
      optParam('p_status', 'text', 'AKTIF'),
      optParam('p_notes', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_physical_room_id: nonEmptyText(128),
        p_nama_ruang_fisik: optNullableText(128),
        p_kapasitas_fisik: optNullableInt(1, 500),
        p_kapasitas_status: optNullableText(64),
        p_status: optNullableText(32),
        p_notes: optNullableText(512),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_UPDATE_PHYSICAL_ROOM',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_physical_room_id ?? ''),
  },

  rpc_admin_set_physical_room_session_allocation: {
    rpcName: 'rpc_admin_set_physical_room_session_allocation',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_physical_room_id', 'text'),
      optParam('p_allocated_seats', 'int', null),
      optParam('p_mode', 'text', 'MANUAL'),
      optParam('p_notes', 'text', null),
      selectedExamPeriod,
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_physical_room_id: nonEmptyText(128),
        p_allocated_seats: optNullableInt(0, 500),
        p_mode: optNullableText(32),
        p_notes: optNullableText(512),
        p_period_id: selectedExamPeriodSchema,
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_PHYSICAL_ROOM_ALLOCATION',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_physical_room_id ?? '')}`,
  },

  rpc_admin_set_room_session_allocation: {
    rpcName: 'rpc_admin_set_room_session_allocation',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      optParam('p_allocated_seats', 'int', null),
      optParam('p_mode', 'text', 'MANUAL'),
      optParam('p_notes', 'text', null),
      selectedExamPeriod,
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_allocated_seats: optNullableInt(0, 500),
        p_mode: optNullableText(32),
        p_notes: optNullableText(512),
        p_period_id: selectedExamPeriodSchema,
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_ROOM_ALLOCATION',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
  },

  // 32-33: Archival & Restore High-Risk Admin RPCs
  rpc_admin_archive_operational_exam_data: {
    rpcName: 'rpc_admin_archive_operational_exam_data',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 15_000,
    paramsOrder: [optParam('p_reason', 'text', 'OPERATIONAL_CLEAN_RESET')],
    paramsSchema: z
      .object({
        p_reason: optNullableText(512),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_ARCHIVE_OPERATIONAL_EXAM_DATA',
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: true,
    }),
  },

  rpc_admin_restore_archived_exam_item: {
    rpcName: 'rpc_admin_restore_archived_exam_item',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [reqParam('p_entity', 'text'), reqParam('p_entity_id', 'text')],
    paramsSchema: z
      .object({
        p_entity: nonEmptyText(64),
        p_entity_id: nonEmptyText(128),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_RESTORE_ARCHIVED_EXAM_ITEM',
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_entity ?? '')}:${String(p.p_entity_id ?? '')}`,
  },

  // 34-36: New SL4 Exam Integrity, Continuity Reconcile & Status RPCs (Migration 0007)
  rpc_record_exam_integrity_event: {
    rpcName: 'rpc_record_exam_integrity_event',
    allowedRoles: ['SISWA', 'PENGAWAS', 'ADMIN'],
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_event_uuid', 'uuid'),
      reqParam('p_event_category', 'text'),
      reqParam('p_signal_code', 'text'),
      optParam('p_client_type', 'text', 'WEB_BROWSER'),
      optParam('p_device_id', 'text', null),
      optParam('p_signals', 'jsonb', {}),
      optParam('p_grace_seconds', 'int', 25),
      optParam('p_final_answers', 'jsonb', []),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_operation_id', 'uuid', null),
      optParam('p_writer_lease_epoch', 'bigint', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_event_uuid: UUID_STRING,
        p_event_category: nonEmptyText(64),
        p_signal_code: nonEmptyText(128),
        p_client_type: optNullableText(64),
        p_device_id: optNullableText(128),
        p_signals: z.record(z.string().max(64), z.unknown()).nullable().optional(),
        p_grace_seconds: optNullableInt(5, 60),
        p_final_answers: answerArraySchema.nullable().optional(),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_expected_answer_reset_at: optNullableText(64),
        p_continuity_nonce: optNullableText(128),
        p_operation_id: UUID_STRING.nullable().optional(),
        p_writer_lease_epoch: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'RECORD_EXAM_INTEGRITY_EVENT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_reconcile_supervised_answers: {
    rpcName: 'rpc_reconcile_supervised_answers',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_answers', 'jsonb'),
      optParam('p_continuity_nonce', 'text', null),
      optParam('p_expected_answer_reset_at', 'timestamptz', null),
      optParam('p_expected_reset_count', 'int', null),
      optParam('p_recovery_grant_id', 'uuid', null),
      optParam('p_operation_id', 'uuid', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_answers: answerArraySchema,
        p_continuity_nonce: optNullableText(128),
        p_expected_answer_reset_at: optNullableText(64),
        p_expected_reset_count: optNullableInt(0, 1_000_000),
        p_recovery_grant_id: UUID_STRING.nullable().optional(),
        p_operation_id: UUID_STRING.nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'RECONCILE_SUPERVISED_ANSWERS',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_get_exam_continuity_status: {
    rpcName: 'rpc_get_exam_continuity_status',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [optParam('p_period_id', 'text', null)],
    paramsSchema: z
      .object({
        p_period_id: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_EXAM_CONTINUITY_STATUS'),
  },

  // ---------------------------------------------------------------------------------------------------------------
  // SL6 final enhancement (migration step 31 / 0011)
  // ---------------------------------------------------------------------------------------------------------------
  rpc_sl6_issue_exam_unlock: {
    rpcName: 'rpc_sl6_issue_exam_unlock',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_purpose', 'text'),
      optParam('p_ttl_seconds', 'int', 90),
      optParam('p_reason_code', 'text', null),
      optParam('p_reason_note', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_purpose: z
          .string()
          .trim()
          .transform((v) => v.toUpperCase())
          .refine((v) => v === 'VIOLATION' || v === 'REENTRY', { message: 'Tujuan harus VIOLATION atau REENTRY.' }),
        p_ttl_seconds: optNullableInt(30, 300),
        p_reason_code: optNullableText(64),
        p_reason_note: optNullableText(512),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ISSUE_EXAM_UNLOCK_AUTHORIZATION',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
    sanitizeForAudit: (_p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      // Never audit the manual token or the QR payload (single-use secrets).
      return {
        attempt_id: obj.attempt_id ?? null,
        purpose: obj.purpose ?? null,
        expires_at: obj.expires_at ?? null,
        ttl_seconds: obj.ttl_seconds ?? null,
        replaced_previous: obj.replaced_previous ?? null,
      };
    },
  },

  rpc_sl6_cancel_exam_unlock: {
    rpcName: 'rpc_sl6_cancel_exam_unlock',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z.object({ p_attempt_id: UUID_STRING }).strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'CANCEL_EXAM_UNLOCK_AUTHORIZATION',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_sl6_exam_unlock_status: {
    rpcName: 'rpc_sl6_exam_unlock_status',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z.object({ p_attempt_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_EXAM_UNLOCK_STATUS'),
  },

  rpc_sl6_redeem_exam_unlock_qr: {
    rpcName: 'rpc_sl6_redeem_exam_unlock_qr',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_qr_payload', 'text'),
      optParam('p_new_continuity_nonce', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_qr_payload: nonEmptyText(64),
        p_new_continuity_nonce: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_REDEEM_EXAM_UNLOCK_QR'),
    sanitizeForAudit: (_p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      return { redeemed: obj.redeemed ?? null, error_code: obj.error_code ?? null, credential: 'QR' };
    },
  },

  rpc_sl6_attempt_recovery_context: {
    rpcName: 'rpc_sl6_attempt_recovery_context',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z.object({ p_attempt_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_ATTEMPT_RECOVERY_CONTEXT'),
  },

  rpc_sl6_package_publication_check: {
    rpcName: 'rpc_sl6_package_publication_check',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [reqParam('p_paket_id', 'text')],
    paramsSchema: z.object({ p_paket_id: nonEmptyText(128) }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_PACKAGE_PUBLICATION_CHECK'),
  },

  rpc_sl6_admin_duplicate_exam_period: {
    rpcName: 'rpc_sl6_admin_duplicate_exam_period',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 15_000,
    paramsOrder: [
      reqParam('p_source_period_id', 'text'),
      reqParam('p_new_period_id', 'text'),
      reqParam('p_nama_periode', 'text'),
      reqParam('p_academic_year', 'text'),
      reqParam('p_semester', 'text'),
      reqParam('p_exam_type', 'text'),
      optParam('p_start_date', 'date', null),
      optParam('p_end_date', 'date', null),
      optParam('p_day_offset', 'int', 0),
      optParam('p_copy_sessions', 'boolean', true),
      optParam('p_dry_run', 'boolean', true),
    ],
    paramsSchema: z
      .object({
        p_source_period_id: nonEmptyText(64),
        p_new_period_id: nonEmptyText(40),
        p_nama_periode: nonEmptyText(160),
        p_academic_year: nonEmptyText(20),
        p_semester: z.enum(['GANJIL', 'GENAP', 'LAINNYA']),
        p_exam_type: nonEmptyText(40),
        p_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_day_offset: optNullableInt(-730, 730),
        p_copy_sessions: optNullableBool(),
        p_dry_run: optNullableBool(),
      })
      .strict(),
    // The preview (dry run) changes nothing; the real duplication is a confirmed, idempotent staff mutation.
    resolveAcxPolicy: (p) =>
      p.p_dry_run === false
        ? {
            actionName: 'DUPLICATE_EXAM_PERIOD',
            requiresConfirmationForStaff: true,
            requiresReauth: false,
            blockedDuringActiveExam: false,
          }
        : {
            actionName: 'PREVIEW_DUPLICATE_EXAM_PERIOD',
            requiresConfirmationForStaff: false,
            requiresReauth: false,
            blockedDuringActiveExam: false,
          },
    extractTargetId: (p) => String(p.p_new_period_id ?? ''),
  },

  // Read-only preview of the same duplication (server forces dry run): no ACX confirmation or idempotency key needed.
  rpc_sl6_admin_preview_exam_period_duplicate: {
    rpcName: 'rpc_sl6_admin_preview_exam_period_duplicate',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_source_period_id', 'text'),
      reqParam('p_new_period_id', 'text'),
      reqParam('p_nama_periode', 'text'),
      reqParam('p_academic_year', 'text'),
      reqParam('p_semester', 'text'),
      reqParam('p_exam_type', 'text'),
      optParam('p_start_date', 'date', null),
      optParam('p_end_date', 'date', null),
      optParam('p_day_offset', 'int', 0),
      optParam('p_copy_sessions', 'boolean', true),
    ],
    paramsSchema: z
      .object({
        p_source_period_id: nonEmptyText(64),
        p_new_period_id: nonEmptyText(40),
        p_nama_periode: nonEmptyText(160),
        p_academic_year: nonEmptyText(20),
        p_semester: z.enum(['GANJIL', 'GENAP', 'LAINNYA']),
        p_exam_type: nonEmptyText(40),
        p_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_day_offset: optNullableInt(-730, 730),
        p_copy_sessions: optNullableBool(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_ADMIN_PREVIEW_EXAM_PERIOD_DUPLICATE'),
  },

  rpc_sl6_lcr_list_revisions: {
    rpcName: 'rpc_sl6_lcr_list_revisions',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 6_000,
    paramsOrder: [
      optParam('p_paket_id', 'text', null),
      optParam('p_limit', 'int', 20),
      optParam('p_before', 'timestamptz', null),
      optParam('p_before_id', 'uuid', null),
    ],
    paramsSchema: z
      .object({
        p_paket_id: optNullableText(128),
        p_limit: optNullableInt(1, 50),
        p_before: z.string().datetime({ offset: true }).nullable().optional(),
        p_before_id: UUID_STRING.nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_LCR_LIST_REVISIONS'),
  },

  // 42-49: Dynamic Operational Config CRUD RPCs (SL9 L40P / Migration 0020)
  rpc_admin_exam_publication_issues: {
    rpcName: 'rpc_admin_exam_publication_issues', allowedRoles: ADMIN_ONLY, isMutation: false,
    allowMustChangePassword: false, returnMode: 'jsonb', statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_period_id', 'text')],
    paramsSchema: z.object({ p_period_id: nonEmptyText(64) }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_EXAM_PUBLICATION_ISSUES'),
  },

  rpc_admin_add_exam_requirement: {
    rpcName: 'rpc_admin_add_exam_requirement', allowedRoles: ADMIN_ONLY, isMutation: true,
    allowMustChangePassword: false, returnMode: 'jsonb', statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_period_id', 'text'), reqParam('p_sesi_id', 'text'), reqParam('p_paket_id', 'text'),
      reqParam('p_grade', 'text'), reqParam('p_rombel', 'text')],
    paramsSchema: z.object({ p_period_id: nonEmptyText(64), p_sesi_id: nonEmptyText(128), p_paket_id: nonEmptyText(128),
      p_grade: z.enum(['X', 'XI', 'XII']), p_rombel: nonEmptyText(100) }).strict(),
    resolveAcxPolicy: staticAcx({ actionName: 'ADMIN_ADD_EXAM_REQUIREMENT', requiresConfirmationForStaff: true,
      requiresReauth: false, blockedDuringActiveExam: false }),
    extractTargetId: (p) => String(p.p_period_id ?? ''),
  },

  rpc_admin_create_exam_period: {
    rpcName: 'rpc_admin_create_exam_period',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_period_id', 'text'),
      reqParam('p_nama_periode', 'text'),
      reqParam('p_academic_year', 'text'),
      reqParam('p_semester', 'text'),
      reqParam('p_exam_type', 'text'),
      optParam('p_start_date', 'date', null),
      optParam('p_end_date', 'date', null),
      optParam('p_notes', 'text', null),
      optParam('p_set_current', 'boolean', false),
    ],
    paramsSchema: z
      .object({
        p_period_id: nonEmptyText(64),
        p_nama_periode: nonEmptyText(160),
        p_academic_year: nonEmptyText(32),
        p_semester: z.enum(['GANJIL', 'GENAP', 'LAINNYA']),
        p_exam_type: nonEmptyText(64),
        p_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_notes: optNullableText(1000),
        p_set_current: optNullableBool(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_CREATE_EXAM_PERIOD',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_period_id ?? ''),
  },

  rpc_admin_update_exam_period: {
    rpcName: 'rpc_admin_update_exam_period',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_period_id', 'text'),
      reqParam('p_nama_periode', 'text'),
      reqParam('p_academic_year', 'text'),
      reqParam('p_semester', 'text'),
      reqParam('p_exam_type', 'text'),
      optParam('p_start_date', 'date', null),
      optParam('p_end_date', 'date', null),
      reqParam('p_status', 'text'),
      optParam('p_notes', 'text', null),
      optParam('p_set_current', 'boolean', false),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_period_id: nonEmptyText(64),
        p_nama_periode: nonEmptyText(160),
        p_academic_year: nonEmptyText(32),
        p_semester: z.enum(['GANJIL', 'GENAP', 'LAINNYA']),
        p_exam_type: nonEmptyText(64),
        p_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        p_status: z.enum(['DRAFT', 'AKTIF', 'ARSIP']),
        p_notes: optNullableText(1000),
        p_set_current: optNullableBool(),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_UPDATE_EXAM_PERIOD',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_period_id ?? ''),
  },

  rpc_admin_create_physical_room: {
    rpcName: 'rpc_admin_create_physical_room',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_physical_room_id', 'text'),
      reqParam('p_kode_ruang_fisik', 'text'),
      reqParam('p_nama_ruang_fisik', 'text'),
      reqParam('p_room_number', 'int'),
      reqParam('p_kapasitas_fisik', 'int'),
      optParam('p_group_count', 'int', 2),
      optParam('p_notes', 'text', null),
      optParam('p_period_id', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_physical_room_id: nonEmptyText(128),
        p_kode_ruang_fisik: nonEmptyText(64),
        p_nama_ruang_fisik: nonEmptyText(128),
        p_room_number: z.number().int().min(1).max(9999),
        p_kapasitas_fisik: z.number().int().min(1).max(500),
        p_group_count: optNullableInt(1, 6),
        p_notes: optNullableText(512),
        p_period_id: optNullableText(64),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_CREATE_PHYSICAL_ROOM',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_physical_room_id ?? ''),
  },

  rpc_admin_set_physical_room_status: {
    rpcName: 'rpc_admin_set_physical_room_status',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_physical_room_id', 'text'),
      reqParam('p_status', 'text'),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_physical_room_id: nonEmptyText(128),
        p_status: z.enum(['AKTIF', 'NONAKTIF']),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_PHYSICAL_ROOM_STATUS',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_physical_room_id ?? ''),
  },

  rpc_admin_create_placement_group: {
    rpcName: 'rpc_admin_create_placement_group',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_physical_room_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      reqParam('p_nama_ruang', 'text'),
      reqParam('p_group_slot', 'text'),
      reqParam('p_kapasitas', 'int'),
      optParam('p_period_id', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_physical_room_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_nama_ruang: nonEmptyText(128),
        p_group_slot: z.string().trim().regex(/^[A-Za-z0-9]{1,8}$/),
        p_kapasitas: z.number().int().min(1).max(500),
        p_period_id: optNullableText(64),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_CREATE_PLACEMENT_GROUP',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_ruang_id ?? ''),
  },

  rpc_admin_rotate_session_token: {
    rpcName: 'rpc_admin_rotate_session_token',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_new_token', 'text'),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_new_token: z.string().trim().regex(/^[A-Za-z0-9_-]{4,32}$/),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_ROTATE_SESSION_TOKEN',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_sesi_id ?? ''),
  },

  rpc_admin_set_session_status: {
    rpcName: 'rpc_admin_set_session_status',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_status', 'text'),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_status: z.enum(['DRAFT', 'AKTIF', 'NONAKTIF', 'SELESAI']),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_SESSION_STATUS',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_sesi_id ?? ''),
  },

  rpc_admin_assign_physical_room_proctor: {
    rpcName: 'rpc_admin_assign_physical_room_proctor',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_physical_room_id', 'text'),
      reqParam('p_id_pengawas', 'text'),
      optParam('p_action', 'text', 'ASSIGN'),
      optParam('p_ruang_id', 'text', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_physical_room_id: nonEmptyText(128),
        p_id_pengawas: nonEmptyText(128),
        p_action: z.enum(['ASSIGN', 'UNASSIGN', 'NONAKTIF']).optional(),
        p_ruang_id: optNullableText(128),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_ASSIGN_PHYSICAL_PROCTOR',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_physical_room_id ?? '')}:${String(p.p_id_pengawas ?? '')}`,
  },

  // --------------------------------------------------------------------------
  // L41P Owner-Approved Features (Migration 0021)
  // --------------------------------------------------------------------------
  rpc_list_active_announcements: {
    rpcName: 'rpc_list_active_announcements',
    allowedRoles: ALL_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [],
    paramsSchema: z.object({}).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_LIST_ACTIVE_ANNOUNCEMENTS'),
  },

  rpc_admin_list_announcements: {
    rpcName: 'rpc_admin_list_announcements',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 5_000,
    paramsOrder: [
      optParam('p_status', 'text', null),
      optParam('p_period_id', 'text', null),
      optParam('p_limit', 'int', 100),
    ],
    paramsSchema: z
      .object({
        p_status: optNullableText(32),
        p_period_id: optNullableText(128),
        p_limit: optNullableInt(1, 200),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_LIST_ANNOUNCEMENTS'),
  },

  rpc_admin_upsert_announcement: {
    rpcName: 'rpc_admin_upsert_announcement',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      optParam('p_id', 'uuid', null),
      optParam('p_title', 'text', ''),
      optParam('p_body_text', 'text', ''),
      optParam('p_severity', 'text', 'INFO'),
      optParam('p_target_roles', 'text[]', ['SISWA']),
      optParam('p_period_id', 'text', null),
      optParam('p_status', 'text', 'DRAFT'),
      optParam('p_starts_at', 'timestamptz', null),
      optParam('p_expires_at', 'timestamptz', null),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_id: UUID_STRING.nullable().optional(),
        p_title: nonEmptyText(160),
        p_body_text: nonEmptyText(2000),
        p_severity: z.enum(['INFO', 'IMPORTANT', 'URGENT']).optional(),
        p_target_roles: z.array(z.enum(['ADMIN', 'GURU', 'PENGAWAS', 'SISWA'])).min(1).max(4).optional(),
        p_period_id: optNullableText(128),
        p_status: z.enum(['DRAFT', 'PUBLISHED', 'INACTIVE', 'ARCHIVED']).optional(),
        p_starts_at: z.string().datetime({ offset: true }).nullable().optional(),
        p_expires_at: z.string().datetime({ offset: true }).nullable().optional(),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_UPSERT_ANNOUNCEMENT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_id ?? p.p_title ?? ''),
  },

  rpc_admin_set_announcement_status: {
    rpcName: 'rpc_admin_set_announcement_status',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_id', 'uuid'),
      reqParam('p_status', 'text'),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_id: UUID_STRING,
        p_status: z.enum(['DRAFT', 'PUBLISHED', 'INACTIVE', 'ARCHIVED']),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_SET_ANNOUNCEMENT_STATUS',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_id ?? ''),
  },

  rpc_teacher_package_results: {
    rpcName: 'rpc_teacher_package_results',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      optParam('p_period_id', 'text', null),
      optParam('p_mapel', 'text', null),
      optParam('p_paket_id', 'text', null),
      optParam('p_kelas', 'text', null),
      optParam('p_mode', 'text', 'ALL'),
      optParam('p_limit', 'int', 250),
      optParam('p_offset', 'int', 0),
    ],
    paramsSchema: z
      .object({
        p_period_id: optNullableText(128),
        p_mapel: optNullableText(128),
        p_paket_id: optNullableText(128),
        p_kelas: optNullableText(64),
        p_mode: z.enum(['ALL', 'OFFICIAL', 'PRACTICE']).optional(),
        p_limit: optNullableInt(1, 500),
        p_offset: optNullableInt(0, 100_000),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_TEACHER_PACKAGE_RESULTS'),
  },

  rpc_package_item_analysis: {
    rpcName: 'rpc_package_item_analysis',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 15_000,
    paramsOrder: [
      reqParam('p_paket_id', 'text'),
      optParam('p_period_id', 'text', null),
      optParam('p_sesi_id', 'text', null),
      optParam('p_kelas', 'text', null),
      optParam('p_mode', 'text', 'OFFICIAL'),
    ],
    paramsSchema: z
      .object({
        p_paket_id: nonEmptyText(128),
        p_period_id: optNullableText(128),
        p_sesi_id: optNullableText(128),
        p_kelas: optNullableText(64),
        p_mode: z.enum(['OFFICIAL', 'PRACTICE', 'ALL']).optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_PACKAGE_ITEM_ANALYSIS'),
  },

  rpc_sl6_lcr_get_revision_detail: {
    rpcName: 'rpc_sl6_lcr_get_revision_detail',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_revision_id', 'uuid')],
    paramsSchema: z.object({ p_revision_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_SL6_LCR_GET_REVISION_DETAIL'),
  },

  rpc_get_room_admin_bundle: {
    rpcName: 'rpc_get_room_admin_bundle',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_sesi_id', 'text'), reqParam('p_ruang_id', 'text')],
    paramsSchema: z.object({ p_sesi_id: nonEmptyText(128), p_ruang_id: nonEmptyText(128) }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_ROOM_ADMIN_BUNDLE'),
  },

  rpc_upsert_room_attendance: {
    rpcName: 'rpc_upsert_room_attendance',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_peserta_id', 'text'),
      reqParam('p_manual_status', 'text'),
      optParam('p_note', 'text', ''),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_peserta_id: nonEmptyText(128),
        p_manual_status: z.enum(['BELUM_DIKONFIRMASI', 'HADIR', 'TERLAMBAT', 'IZIN', 'SAKIT', 'ALPA']),
        p_note: optNullableText(500),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'UPSERT_ROOM_ATTENDANCE',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_peserta_id ?? '')}`,
  },

  rpc_upsert_room_minutes: {
    rpcName: 'rpc_upsert_room_minutes',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      optParam('p_room_condition', 'text', 'TERTIB'),
      optParam('p_general_notes', 'text', ''),
      optParam('p_proctor_names_override', 'text', ''),
      optParam('p_finalize', 'boolean', false),
      optParam('p_expected_version', 'int', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_room_condition: z.enum(['TERTIB', 'TERTIB_DENGAN_CATATAN', 'GANGGUAN_TEKNIS', 'DARURAT']).optional(),
        p_general_notes: optNullableText(4000),
        p_proctor_names_override: optNullableText(500),
        p_finalize: optNullableBool(),
        p_expected_version: optNullableInt(0, 1_000_000),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'UPSERT_ROOM_MINUTES',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
  },

  rpc_upsert_room_incident: {
    rpcName: 'rpc_upsert_room_incident',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      optParam('p_id', 'uuid', null),
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      optParam('p_category', 'text', 'LAINNYA'),
      optParam('p_severity', 'text', 'RINGAN'),
      optParam('p_affected_id_siswa', 'text', null),
      reqParam('p_description', 'text'),
      optParam('p_resolution', 'text', ''),
      optParam('p_expected_version', 'int', null),
    ],
    paramsSchema: z
      .object({
        p_id: UUID_STRING.nullable().optional(),
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_category: z
          .enum(['TEKNIS_PERANGKAT', 'JARINGAN', 'PESERTA_TERLAMBAT', 'KETERTIBAN', 'KOREKSI_SOAL', 'LAINNYA'])
          .optional(),
        p_severity: z.enum(['INFO', 'RINGAN', 'SEDANG', 'BERAT']).optional(),
        p_affected_id_siswa: optNullableText(128),
        p_description: nonEmptyText(2000),
        p_resolution: optNullableText(1000),
        p_expected_version: optNullableInt(0, 1_000_000),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'UPSERT_ROOM_INCIDENT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
  },

  rpc_archive_room_incident: {
    rpcName: 'rpc_archive_room_incident',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_id', 'uuid'), optParam('p_expected_version', 'int', null)],
    paramsSchema: z
      .object({
        p_id: UUID_STRING,
        p_expected_version: optNullableInt(0, 1_000_000),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ARCHIVE_ROOM_INCIDENT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_id ?? ''),
  },

  rpc_get_student_practice_review: {
    rpcName: 'rpc_get_student_practice_review',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z.object({ p_attempt_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_GET_STUDENT_PRACTICE_REVIEW'),
  },

  rpc_admin_list_audit_logs: {
    rpcName: 'rpc_admin_list_audit_logs_by_view',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      optParam('p_category', 'text', 'all'),
      optParam('p_from', 'timestamptz', null),
      optParam('p_to', 'timestamptz', null),
      optParam('p_role', 'text', null),
      optParam('p_action', 'text', null),
      optParam('p_actor', 'text', null),
      optParam('p_search', 'text', null),
      optParam('p_cursor_at', 'timestamptz', null),
      optParam('p_cursor_id', 'uuid', null),
      optParam('p_limit', 'int', 100),
      optParam('p_audit_view', 'text', 'operational'),
    ],
    paramsSchema: z
      .object({
        p_category: z.enum(['all', 'activity', 'violation', 'session', 'operational']).optional(),
        p_from: z.string().datetime({ offset: true }).nullable().optional(),
        p_to: z.string().datetime({ offset: true }).nullable().optional(),
        p_role: optNullableText(32),
        p_action: optNullableText(128),
        p_actor: optNullableText(128),
        p_search: optNullableText(200),
        p_cursor_at: z.string().datetime({ offset: true }).nullable().optional(),
        p_cursor_id: UUID_STRING.nullable().optional(),
        p_limit: optNullableInt(1, 200),
        p_audit_view: z.enum(['operational', 'diagnostic', 'all']).optional(),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_LIST_AUDIT_LOGS'),
  },

  rpc_admin_preview_audit_diagnostic: {
    rpcName: 'rpc_admin_preview_audit_diagnostic', allowedRoles: ADMIN_ONLY, isMutation: false,
    allowMustChangePassword: false, returnMode: 'jsonb', statementTimeoutMs: 5_000,
    paramsOrder: [reqParam('p_event_id', 'uuid')],
    paramsSchema: z.object({ p_event_id: UUID_STRING }).strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_ADMIN_PREVIEW_AUDIT_DIAGNOSTIC'),
  },

  rpc_admin_classify_audit_diagnostic: {
    rpcName: 'rpc_admin_classify_audit_diagnostic', allowedRoles: ADMIN_ONLY, isMutation: true,
    allowMustChangePassword: false, returnMode: 'jsonb', statementTimeoutMs: 5_000,
    paramsOrder: [reqParam('p_event_id', 'uuid'), reqParam('p_reason', 'text')],
    paramsSchema: z.object({ p_event_id: UUID_STRING, p_reason: z.string().trim().min(8).max(500) }).strict(),
    resolveAcxPolicy: staticAcx({ actionName: 'ADMIN_CLASSIFY_AUDIT_DIAGNOSTIC', requiresConfirmationForStaff: true,
      requiresReauth: false, blockedDuringActiveExam: false }),
    extractTargetId: (p) => String(p.p_event_id ?? ''),
  },

  // --------------------------------------------------------------------------
  // SL10 RC8 Wave 3 (Migration 0026 — WP-05, WP-06, WP-08)
  // --------------------------------------------------------------------------
  rpc_append_room_minutes_addendum: {
    rpcName: 'rpc_append_room_minutes_addendum',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      reqParam('p_addendum_note', 'text'),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_addendum_note: z.string().trim().min(3).max(2000),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'APPEND_ROOM_MINUTES_ADDENDUM',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
  },

  rpc_send_directed_warning: {
    rpcName: 'rpc_send_directed_warning',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      reqParam('p_message_text', 'text'),
      optParam('p_severity', 'text', 'PERINGATAN'),
      optParam('p_target_attempt_id', 'uuid', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_message_text: nonEmptyText(500),
        p_severity: z
          .preprocess(
            (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
            z.enum(['INFO', 'PERINGATAN', 'TEGAS'])
          )
          .nullable()
          .optional(),
        p_target_attempt_id: UUID_STRING.nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'SEND_DIRECTED_WARNING',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) =>
      p.p_target_attempt_id ? String(p.p_target_attempt_id) : `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
  },

  rpc_student_request_help: {
    rpcName: 'rpc_student_request_help',
    allowedRoles: SISWA_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_category', 'text', 'TEKNIS'),
      optParam('p_message_text', 'text', ''),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_category: z
          .preprocess(
            (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
            z.enum(['TEKNIS', 'KONEKSI', 'SOAL_TAMPILAN', 'AKSESIBILITAS', 'LAINNYA'])
          )
          .nullable()
          .optional(),
        p_message_text: optNullableText(500),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('RPC_STUDENT_REQUEST_HELP'),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_staff_acknowledge_help_request: {
    rpcName: 'rpc_staff_acknowledge_help_request',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_help_id', 'uuid'),
      optParam('p_status', 'text', 'ACKNOWLEDGED'),
      optParam('p_resolution_note', 'text', ''),
    ],
    paramsSchema: z
      .object({
        p_help_id: UUID_STRING,
        p_status: z
          .preprocess(
            (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
            z.enum(['ACKNOWLEDGED', 'RESOLVED'])
          )
          .nullable()
          .optional(),
        p_resolution_note: optNullableText(500),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STAFF_ACKNOWLEDGE_HELP_REQUEST',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_help_id ?? ''),
  },

  rpc_staff_set_inspection_hold: {
    rpcName: 'rpc_staff_set_inspection_hold',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_hold_active', 'boolean'),
      optParam('p_reason', 'text', ''),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_hold_active: z.boolean(),
        p_reason: optNullableText(500),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STAFF_SET_INSPECTION_HOLD',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_staff_record_flag_review: {
    rpcName: 'rpc_staff_record_flag_review',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      reqParam('p_decision_type', 'text'),
      reqParam('p_reason_code', 'text'),
      reqParam('p_reason_note', 'text'),
      optParam('p_violation_log_id', 'uuid', null),
      optParam('p_incident_id', 'uuid', null),
      optParam('p_expires_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_decision_type: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
          z.enum([
            'INSPECTION_NOTE',
            'ESCALATED_TO_ADMIN',
            'FLAG_CONFIRMED',
            'FLAG_REVERSED_FALSE_POSITIVE',
            'EMERGENCY_EXCEPTION',
            'ACADEMIC_REVIEW_CLEARED',
            'ACADEMIC_REVIEW_RETAINED',
          ])
        ),
        p_reason_code: z.string().trim().min(2).max(64),
        p_reason_note: z.string().trim().min(3).max(1000),
        p_violation_log_id: UUID_STRING.nullable().optional(),
        p_incident_id: UUID_STRING.nullable().optional(),
        p_expires_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: (p) => {
      const dec = String(p.p_decision_type ?? '').trim().toUpperCase();
      return {
        actionName: 'STAFF_RECORD_FLAG_REVIEW',
        requiresConfirmationForStaff: true,
        requiresReauth: dec === 'FLAG_REVERSED_FALSE_POSITIVE' || dec === 'EMERGENCY_EXCEPTION',
        blockedDuringActiveExam: false,
      };
    },
    extractTargetId: (p) => String(p.p_attempt_id ?? ''),
  },

  rpc_staff_manage_accommodation: {
    rpcName: 'rpc_staff_manage_accommodation',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_id_siswa', 'text'),
      optParam('p_attempt_id', 'uuid', null),
      optParam('p_extra_grace_seconds', 'int', 0),
      optParam('p_fullscreen_exempt', 'boolean', false),
      optParam('p_reason', 'text', ''),
      optParam('p_active', 'boolean', true),
      optParam('p_expires_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_id_siswa: nonEmptyText(128),
        p_attempt_id: UUID_STRING.nullable().optional(),
        p_extra_grace_seconds: optNullableInt(0, 95),
        p_fullscreen_exempt: optNullableBool(),
        p_reason: optNullableText(500),
        p_active: optNullableBool(),
        p_expires_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: (p) => ({
      actionName: 'STAFF_MANAGE_ACCOMMODATION',
      requiresConfirmationForStaff: true,
      requiresReauth: Boolean(p.p_fullscreen_exempt),
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_attempt_id ?? p.p_id_siswa ?? ''),
  },

  rpc_staff_verify_submission_receipt: {
    rpcName: 'rpc_staff_verify_submission_receipt',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [reqParam('p_verification_code', 'text')],
    paramsSchema: z
      .object({
        p_verification_code: nonEmptyText(64),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('STAFF_VERIFY_SUBMISSION_RECEIPT'),
  },

  rpc_admin_create_audit_checkpoint: {
    rpcName: 'rpc_admin_create_audit_checkpoint',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 15_000,
    paramsOrder: [
      reqParam('p_stream_name', 'text'),
      optParam('p_window_from', 'timestamptz', null),
      optParam('p_window_to', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_stream_name: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
          z.enum(['activity', 'violation', 'session', 'operational'])
        ),
        p_window_from: z.string().datetime({ offset: true }).nullable().optional(),
        p_window_to: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_CREATE_AUDIT_CHECKPOINT',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_stream_name ?? ''),
  },

  rpc_admin_verify_audit_checkpoints: {
    rpcName: 'rpc_admin_verify_audit_checkpoints',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [reqParam('p_stream_name', 'text')],
    paramsSchema: z
      .object({
        p_stream_name: z.preprocess(
          (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
          z.enum(['activity', 'violation', 'session', 'operational'])
        ),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('ADMIN_VERIFY_AUDIT_CHECKPOINTS'),
  },

  rpc_staff_issue_attendance_qr: {
    rpcName: 'rpc_staff_issue_attendance_qr',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_peserta_id', 'text'),
      optParam('p_ttl_minutes', 'int', 120),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_peserta_id: nonEmptyText(128),
        p_ttl_minutes: optNullableInt(10, 720),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STAFF_ISSUE_ATTENDANCE_QR',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_peserta_id ?? '')}`,
    sanitizeForAudit: (_p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      return {
        sesi_id: obj.sesi_id ?? null,
        peserta_id: obj.peserta_id ?? null,
        expires_at: obj.expires_at ?? null,
      };
    },
  },

  rpc_staff_verify_attendance_qr: {
    rpcName: 'rpc_staff_verify_attendance_qr',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_ruang_id', 'text'),
      reqParam('p_qr_payload', 'text'),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
        p_qr_payload: nonEmptyText(1024),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STAFF_VERIFY_ATTENDANCE_QR',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => `${String(p.p_sesi_id ?? '')}:${String(p.p_ruang_id ?? '')}`,
    sanitizeForAudit: (_p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      return {
        verified: obj.verified ?? obj.ok ?? null,
        sesi_id: obj.sesi_id ?? null,
        ruang_id: obj.ruang_id ?? null,
        peserta_id: obj.peserta_id ?? null,
      };
    },
  },

  rpc_admin_rotate_session_token_v2: {
    rpcName: 'rpc_admin_rotate_session_token_v2',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_sesi_id', 'text'),
      reqParam('p_new_token', 'text'),
      optParam('p_ttl_seconds', 'int', null),
      optParam('p_overlap_seconds', 'int', 120),
      optParam('p_expected_updated_at', 'timestamptz', null),
    ],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_new_token: z
          .string()
          .trim()
          .transform((v) => v.toUpperCase())
          .refine((v) => /^[A-Z0-9_-]{4,32}$/.test(v), {
            message: 'Kode Masuk Ujian harus 4-32 karakter (A-Z, 0-9, -, _).',
          }),
        p_ttl_seconds: optNullableInt(60, 86_400),
        p_overlap_seconds: optNullableInt(0, 1_800),
        p_expected_updated_at: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'ADMIN_ROTATE_SESSION_TOKEN_V2',
      requiresConfirmationForStaff: true,
      requiresReauth: true,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_sesi_id ?? ''),
    sanitizeForAudit: (p, rawResult) => {
      const obj = rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : {};
      return {
        ok: obj.ok ?? null,
        sesi_id: obj.sesi_id ?? p.p_sesi_id ?? null,
        token_ttl_seconds: obj.token_ttl_seconds ?? null,
        previous_token_valid_until: obj.previous_token_valid_until ?? null,
      };
    },
  },

  rpc_staff_list_attempt_timeline: {
    rpcName: 'rpc_staff_list_attempt_timeline',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [
      reqParam('p_attempt_id', 'uuid'),
      optParam('p_cursor_at', 'timestamptz', null),
      optParam('p_cursor_id', 'uuid', null),
      optParam('p_limit', 'int', 50),
    ],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
        p_cursor_at: z.string().datetime({ offset: true }).nullable().optional(),
        p_cursor_id: UUID_STRING.nullable().optional(),
        p_limit: optNullableInt(1, 200),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('STAFF_LIST_ATTEMPT_TIMELINE'),
  },

  rpc_get_room_bap_draft: {
    rpcName: 'rpc_get_room_bap_draft',
    allowedRoles: ADMIN_PENGAWAS,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_sesi_id', 'text'), reqParam('p_ruang_id', 'text')],
    paramsSchema: z
      .object({
        p_sesi_id: nonEmptyText(128),
        p_ruang_id: nonEmptyText(128),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('GET_ROOM_BAP_DRAFT'),
  },

  rpc_admin_get_flagged_escalations: {
    rpcName: 'rpc_admin_get_flagged_escalations',
    allowedRoles: ADMIN_ONLY,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [optParam('p_sesi_id', 'text', null), optParam('p_limit', 'int', 50)],
    paramsSchema: z
      .object({
        p_sesi_id: optNullableText(128),
        p_limit: optNullableInt(1, 200),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('ADMIN_GET_FLAGGED_ESCALATIONS'),
  },

  // --------------------------------------------------------------------------
  // SL10 RC8 Wave 4 (Migration 0027 — WP-07: Question/Option/Stimulus Ordering)
  // --------------------------------------------------------------------------
  rpc_staff_set_question_presentation: {
    rpcName: 'rpc_staff_set_question_presentation',
    allowedRoles: ADMIN_GURU,
    allowMustChangePassword: false,
    isMutation: true,
    returnMode: 'jsonb',
    statementTimeoutMs: 8_000,
    paramsOrder: [
      reqParam('p_question_id', 'uuid'),
      optParam('p_option_shuffle_mode', 'text', 'AUTO'),
      optParam('p_stimulus_group_id', 'text', null),
      optParam('p_stimulus_order', 'int', 0),
    ],
    paramsSchema: z
      .object({
        p_question_id: UUID_STRING,
        p_option_shuffle_mode: z
          .preprocess(
            (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
            z.enum(['AUTO', 'SHUFFLE', 'FIXED'])
          )
          .nullable()
          .optional(),
        p_stimulus_group_id: optNullableText(64),
        p_stimulus_order: optNullableInt(0, 10_000),
      })
      .strict(),
    resolveAcxPolicy: staticAcx({
      actionName: 'STAFF_SET_QUESTION_PRESENTATION',
      requiresConfirmationForStaff: true,
      requiresReauth: false,
      blockedDuringActiveExam: false,
    }),
    extractTargetId: (p) => String(p.p_question_id ?? ''),
  },

  // --------------------------------------------------------------------------
  // SL10 RC8 Wave 5 (Migration 0028 — WP-09: Post-Exam Review Analytics & Forensics)
  // --------------------------------------------------------------------------
  rpc_staff_get_post_exam_review_analytics: {
    rpcName: 'rpc_staff_get_post_exam_review_analytics',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 12_000,
    paramsOrder: [
      reqParam('p_paket_id', 'text'),
      optParam('p_sesi_id', 'text', null),
      optParam('p_ruang_id', 'text', null),
      optParam('p_period_id', 'text', null),
      optParam('p_limit', 'int', 200),
    ],
    paramsSchema: z
      .object({
        p_paket_id: nonEmptyText(128),
        p_sesi_id: optNullableText(128),
        p_ruang_id: optNullableText(128),
        p_period_id: optNullableText(128),
        p_limit: optNullableInt(1, 300),
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('STAFF_GET_POST_EXAM_REVIEW_ANALYTICS'),
  },

  rpc_staff_get_attempt_forensic_report: {
    rpcName: 'rpc_staff_get_attempt_forensic_report',
    allowedRoles: STAFF_ROLES,
    allowMustChangePassword: false,
    isMutation: false,
    returnMode: 'jsonb',
    statementTimeoutMs: 10_000,
    paramsOrder: [reqParam('p_attempt_id', 'uuid')],
    paramsSchema: z
      .object({
        p_attempt_id: UUID_STRING,
      })
      .strict(),
    resolveAcxPolicy: readOnlyPolicy('STAFF_GET_ATTEMPT_FORENSIC_REPORT'),
  },
});

export const DENIED_RPCS: Readonly<Record<string, DeniedRpcEntry>> = Object.freeze({
  can_read_exam_media_object: {
    rpcName: 'can_read_exam_media_object',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Dialihkan ke pengawal media privat SL5 (`/functions/exam-media-guard`), dilarang lewat RPC gateway.',
  },
  can_write_exam_media_object: {
    rpcName: 'can_write_exam_media_object',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Dialihkan ke layanan media privat SL5, dilarang lewat RPC gateway.',
  },
  is_exam_media_storage_enabled: {
    rpcName: 'is_exam_media_storage_enabled',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Konfigurasi internal penyimpanan media SL5 tidak diekspos sebagai RPC publik.',
  },
  rpc_authorize_exam_media_read: {
    rpcName: 'rpc_authorize_exam_media_read',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Khusus pengawal internal Nginx X-Accel-Redirect pada SL5.',
  },
  rpc_admin_link_provisioned_account: {
    rpcName: 'rpc_admin_link_provisioned_account',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Provisioning akun dikelola layanan `/api/auth/*` SL3 yang memverifikasi sesi dan Argon2id.',
  },
  rpc_admin_record_credential_reset: {
    rpcName: 'rpc_admin_record_credential_reset',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Reset kredensial wajib lewat layanan `/api/auth/*` SL3 agar tidak mem-bypass hashing.',
  },
  rpc_check_and_record_login_attempt: {
    rpcName: 'rpc_check_and_record_login_attempt',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Rate limiting login dikelola internal oleh `/api/auth/login`.',
  },
  rpc_prepare_login_attempt: {
    rpcName: 'rpc_prepare_login_attempt',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Pra-pemeriksaan login dikelola internal oleh `/api/auth/login`.',
  },
  rpc_resolve_login_identifier: {
    rpcName: 'rpc_resolve_login_identifier',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Resolusi identitas dikelola `/api/auth/resolve-login` (CF-04).',
  },
  rpc_service_bootstrap_first_admin: {
    rpcName: 'rpc_service_bootstrap_first_admin',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Bootstrap Admin pertama hanya lewat `/api/auth/bootstrap-first-admin`.',
  },
  rpc_service_complete_password_change: {
    rpcName: 'rpc_service_complete_password_change',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Perubahan kata sandi hanya lewat `/api/auth/password/change`.',
  },
  rpc_verify_admin_caller: {
    rpcName: 'rpc_verify_admin_caller',
    category: 'EDGE_FUNCTION_ONLY',
    reason: 'Helper internal verifikasi Admin.',
  },
  rpc_sl5_authorize_exam_media_object: {
    rpcName: 'rpc_sl5_authorize_exam_media_object',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Otorisasi baca media per-permintaan hanya lewat `/functions/exam-media-guard` SL5.',
  },
  rpc_sl5_media_upload_preflight: {
    rpcName: 'rpc_sl5_media_upload_preflight',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Prapemeriksaan unggah media hanya lewat layanan media SL5 (ACX + CF-05).',
  },
  rpc_sl5_register_exam_media_asset: {
    rpcName: 'rpc_sl5_register_exam_media_asset',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Registrasi aset media hanya lewat layanan media SL5 setelah publikasi atomik.',
  },
  rpc_sl5_retire_exam_media_asset: {
    rpcName: 'rpc_sl5_retire_exam_media_asset',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Pensiun media non-destruktif hanya lewat layanan media SL5 (ACX + reauth).',
  },
  rpc_sl5_media_reconcile_lookup: {
    rpcName: 'rpc_sl5_media_reconcile_lookup',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Lookup rekonsiliasi CF-05 hanya untuk `/api/media/reconcile` (Admin).',
  },
  can_manage_exam_content_for_package: {
    rpcName: 'can_manage_exam_content_for_package',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Predikat otorisasi mata pelajaran internal (dipakai SQL/RLS), bukan RPC klien.',
  },
  rpc_sl5_fetch_realtime_events: {
    rpcName: 'rpc_sl5_fetch_realtime_events',
    category: 'SL5_REALTIME_ONLY',
    reason: 'Pengambilan kursor gap-free hanya lewat SSE `/api/realtime/stream` SL5.',
  },
  rpc_sl5_lcr_get_question_state: {
    rpcName: 'rpc_sl5_lcr_get_question_state',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/questions/state`.',
  },
  rpc_sl5_lcr_preview_question_revision: {
    rpcName: 'rpc_sl5_lcr_preview_question_revision',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/questions/preview`.',
  },
  rpc_sl5_lcr_commit_question_revision: {
    rpcName: 'rpc_sl5_lcr_commit_question_revision',
    category: 'SL5_LCR_ONLY',
    reason: 'Revisi langsung wajib lewat `/api/lcr/questions/revise` (ACX + reauth + idempotensi).',
  },
  rpc_sl5_lcr_my_revision_notices: {
    rpcName: 'rpc_sl5_lcr_my_revision_notices',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/attempts/:attemptId/notices`.',
  },
  rpc_sl5_lcr_acknowledge_revision_notice: {
    rpcName: 'rpc_sl5_lcr_acknowledge_revision_notice',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/notices/:noticeId/acknowledge`.',
  },
  rpc_sl5_lcr_revision_delivery_status: {
    rpcName: 'rpc_sl5_lcr_revision_delivery_status',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/revisions/:revisionId/delivery`.',
  },
  rpc_sl5_lcr_reassessment_preview: {
    rpcName: 'rpc_sl5_lcr_reassessment_preview',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/revisions/:revisionId/reassessment-preview` (tanpa ubah nilai).',
  },
  rpc_sl5_lcr_resolve_revision_notices: {
    rpcName: 'rpc_sl5_lcr_resolve_revision_notices',
    category: 'SL5_LCR_ONLY',
    reason: 'Hanya lewat `/api/lcr/attempts/:attemptId/notices/resolve` (siswa pemilik attempt).',
  },
  rpc_sl5_reassessment_preview: {
    rpcName: 'rpc_sl5_reassessment_preview',
    category: 'SL5_SCORING_ONLY',
    reason: 'Hanya lewat `/api/scoring/reassessment/preview` (baca-saja, cakupan mapel).',
  },
  rpc_sl5_reassessment_execute: {
    rpcName: 'rpc_sl5_reassessment_execute',
    category: 'SL5_SCORING_ONLY',
    reason: 'Eksekusi penilaian ulang wajib lewat `/api/scoring/reassessment/execute` (ACX + reauth + idempotensi).',
  },
  rpc_sl5_reassessment_resume: {
    rpcName: 'rpc_sl5_reassessment_resume',
    category: 'SL5_SCORING_ONLY',
    reason: 'Lanjutan batch wajib lewat `/api/scoring/reassessment/runs/:runId/resume` (ACX + reauth).',
  },
  rpc_sl5_reassessment_run_status: {
    rpcName: 'rpc_sl5_reassessment_run_status',
    category: 'SL5_SCORING_ONLY',
    reason: 'Hanya lewat `/api/scoring/reassessment/runs/:runId`.',
  },
  rpc_sl5_bonus_preview: {
    rpcName: 'rpc_sl5_bonus_preview',
    category: 'SL5_SCORING_ONLY',
    reason: 'Hanya lewat `/api/scoring/bonus/preview` (simulasi baca-saja).',
  },
  rpc_sl5_bonus_commit: {
    rpcName: 'rpc_sl5_bonus_commit',
    category: 'SL5_SCORING_ONLY',
    reason: 'Keputusan bonus wajib lewat `/api/scoring/bonus/commit` (ACX + reauth + idempotensi).',
  },
  rpc_sl5_scoring_history: {
    rpcName: 'rpc_sl5_scoring_history',
    category: 'SL5_SCORING_ONLY',
    reason: 'Hanya lewat `/api/scoring/history`.',
  },
  rpc_sl5_result_score_versions: {
    rpcName: 'rpc_sl5_result_score_versions',
    category: 'SL5_SCORING_ONLY',
    reason: 'Hanya lewat `/api/scoring/results/:resultId/versions`.',
  },
  rpc_sl5_bank_soal_authorization_gaps: {
    rpcName: 'rpc_sl5_bank_soal_authorization_gaps',
    category: 'SL5_SCORING_ONLY',
    reason: 'Laporan Admin lewat `/api/scoring/authorization-gaps` (baca-saja).',
  },
  sl5_is_assigned_teacher_subject: {
    rpcName: 'sl5_is_assigned_teacher_subject',
    category: 'INTERNAL_ONLY',
    reason: 'Predikat otorisasi mapel internal (dipakai RLS Bank Soal), bukan RPC klien.',
  },
  rpc_verify_realtime_rls_status: {
    rpcName: 'rpc_verify_realtime_rls_status',
    category: 'INTERNAL_ONLY',
    reason: 'Diagnostik internal infrastruktur DB.',
  },
  rpc_admin_prune_realtime_outbox: {
    rpcName: 'rpc_admin_prune_realtime_outbox',
    category: 'INTERNAL_ONLY',
    reason: 'Pemeliharaan outbox dijadwalkan secara internal di server.',
  },
  rpc_check_operational_action_idempotency: {
    rpcName: 'rpc_check_operational_action_idempotency',
    category: 'INTERNAL_ONLY',
    reason: 'Dipanggil eksklusif oleh middleware ACX server.',
  },
  rpc_claim_operational_action_idempotency: {
    rpcName: 'rpc_claim_operational_action_idempotency',
    category: 'INTERNAL_ONLY',
    reason: 'Klaim idempotensi atomik hanya dipanggil oleh transaksi server ACX.',
  },
  rpc_finalize_operational_action_idempotency: {
    rpcName: 'rpc_finalize_operational_action_idempotency',
    category: 'INTERNAL_ONLY',
    reason: 'Finalisasi idempotensi ACX hanya dipanggil oleh transaksi server ACX.',
  },
  rpc_record_operational_action_audit: {
    rpcName: 'rpc_record_operational_action_audit',
    category: 'INTERNAL_ONLY',
    reason: 'Jejak audit ACX wajib ditulis atomik oleh server, dilarang dipalsukan klien.',
  },
  assert_official_jwt_env: {
    rpcName: 'assert_official_jwt_env',
    category: 'INTERNAL_ONLY',
    reason: 'Guard isolasi internal SQL.',
  },
  _merge_answer_payload: {
    rpcName: '_merge_answer_payload',
    category: 'INTERNAL_ONLY',
    reason: 'Helper internal SECURITY DEFINER yang direvoke dari seluruh role klien.',
  },
  _merge_answer_payload_detailed: {
    rpcName: '_merge_answer_payload_detailed',
    category: 'INTERNAL_ONLY',
    reason: 'Helper internal deteksi konflik revisi jawaban yang direvoke dari seluruh role klien.',
  },
  _l41_can_view_subject_analytics: {
    rpcName: '_l41_can_view_subject_analytics',
    category: 'INTERNAL_ONLY',
    reason: 'Predikat otorisasi mapel internal untuk hasil & analisis butir (L41P), bukan RPC klien.',
  },
  _l41_is_proctor_assigned_room_session: {
    rpcName: '_l41_is_proctor_assigned_room_session',
    category: 'INTERNAL_ONLY',
    reason: 'Predikat penugasan pengawas ruang internal (L41P), bukan RPC klien.',
  },
  resolve_room_scope_key: {
    rpcName: 'resolve_room_scope_key',
    category: 'INTERNAL_ONLY',
    reason: 'Helper pemetaan ruang fisik internal SQL (L41P), bukan RPC klien.',
  },
  rpc_verify_monitoring_scope: {
    rpcName: 'rpc_verify_monitoring_scope',
    category: 'INTERNAL_ONLY',
    reason: 'Verifikator otorisasi ruang pra-cache internal gateway (RC11), bukan RPC klien langsung.',
  },
  rpc_get_media_maintenance_fence_status: {
    rpcName: 'rpc_get_media_maintenance_fence_status',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Hanya lewat `/api/media/reconcile/fence` (otorisasi Admin resmi).',
  },
  rpc_recover_media_maintenance_fence: {
    rpcName: 'rpc_recover_media_maintenance_fence',
    category: 'SL5_MEDIA_ONLY',
    reason: 'Pemulihan penanda media wajib lewat `/api/media/reconcile/recover` (ACX + reauth + idempotensi + rekonsiliasi jurnal).',
  },
  _sl10_validate_unlock_reason: {
    rpcName: '_sl10_validate_unlock_reason',
    category: 'INTERNAL_ONLY',
    reason: 'Helper internal validasi alasan pembukaan kunci ujian SL10, bukan RPC klien.',
  },
  _sl10_record_qbank_access_audit: {
    rpcName: '_sl10_record_qbank_access_audit',
    category: 'INTERNAL_ONLY',
    reason: 'Helper audit internal akses & ekspor bank soal SL10, bukan RPC klien.',
  },
  _sl10_question_order_key: {
    rpcName: '_sl10_question_order_key',
    category: 'INTERNAL_ONLY',
    reason: 'Helper deterministik urutan soal & kelompok stimulus SL10, bukan RPC klien.',
  },
  _sl10_is_position_dependent_option: {
    rpcName: '_sl10_is_position_dependent_option',
    category: 'INTERNAL_ONLY',
    reason: 'Predikat internal deteksi opsi bergantung posisi, bukan RPC klien.',
  },
  _sl10_compute_option_order: {
    rpcName: '_sl10_compute_option_order',
    category: 'INTERNAL_ONLY',
    reason: 'Helper internal permutasi opsi deterministik SL10, bukan RPC klien.',
  },
  _sl10_resolve_effective_option_order: {
    rpcName: '_sl10_resolve_effective_option_order',
    category: 'INTERNAL_ONLY',
    reason: 'Helper internal rekonsiliasi urutan opsi tersimpan SL10, bukan RPC klien.',
  },
  _sl10_pin_attempt_presentation_row: {
    rpcName: '_sl10_pin_attempt_presentation_row',
    category: 'INTERNAL_ONLY',
    reason: 'Fungsi trigger internal penyematan presentasi attempt SL10, bukan RPC klien.',
  },
  _sl10_track_answer_transition: {
    rpcName: '_sl10_track_answer_transition',
    category: 'INTERNAL_ONLY',
    reason: 'Fungsi trigger internal penghitung transisi jawaban sah SL10, bukan RPC klien.',
  },
});

