import { AuthServiceError, type ApprovedAppRole } from './types.js';

export type Sl3ResourceName =
  | 'auth_profile'
  | 'active_sessions'
  | 'students_directory'
  | 'proctors_directory'
  | 'account_provision'
  | 'account_status_update'
  | 'staff_capabilities_update';

export const SENSITIVE_FORBIDDEN_COLUMNS: ReadonlySet<string> = new Set([
  'password',
  'password_hash',
  'password_algo',
  'token_hash',
  'refresh_token',
  'refresh_token_hash',
  'rotation_request_id_hash',
  'transfer_ticket',
  'transfer_ticket_hash',
  'kunci_jawaban',
  'active_token_hash',
  'auth_rate_limits',
  'secret',
]);

const READ_COLUMN_ALLOWLISTS: Record<
  'auth_profile' | 'active_sessions' | 'students_directory' | 'proctors_directory',
  Record<ApprovedAppRole, readonly string[]>
> = {
  auth_profile: {
    ADMIN: [
      'user_id',
      'role',
      'linked_entity_id',
      'display_name',
      'must_change_password',
      'credential_state',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'account_status',
      'account_env',
    ],
    GURU: [
      'user_id',
      'role',
      'linked_entity_id',
      'display_name',
      'must_change_password',
      'credential_state',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'account_status',
      'account_env',
    ],
    PENGAWAS: [
      'user_id',
      'role',
      'linked_entity_id',
      'display_name',
      'must_change_password',
      'credential_state',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'account_status',
      'account_env',
    ],
    SISWA: [
      'user_id',
      'role',
      'linked_entity_id',
      'display_name',
      'must_change_password',
      'credential_state',
      'account_status',
      'account_env',
    ],
  },
  active_sessions: {
    ADMIN: [
      'session_id',
      'user_id',
      'app_role',
      'display_name',
      'linked_entity_id',
      'kelas',
      'policy_label',
      'client_type',
      'device_id',
      'device_label',
      'ip_address',
      'status',
      'created_at',
      'last_seen_at',
      'expires_at',
      'account_env',
    ],
    PENGAWAS: [
      'session_id',
      'user_id',
      'app_role',
      'display_name',
      'linked_entity_id',
      'kelas',
      'policy_label',
      'client_type',
      'device_id',
      'device_label',
      'status',
      'created_at',
      'last_seen_at',
      'expires_at',
      'account_env',
    ],
    GURU: [
      'session_id',
      'app_role',
      'client_type',
      'device_id',
      'status',
      'created_at',
      'last_seen_at',
      'expires_at',
    ],
    SISWA: [
      'session_id',
      'app_role',
      'client_type',
      'device_id',
      'status',
      'created_at',
      'last_seen_at',
      'expires_at',
    ],
  },
  students_directory: {
    ADMIN: [
      'id_siswa',
      'nis',
      'nama',
      'kelas',
      'username',
      'status',
      'credential_state',
      'initial_pin_printed_at',
      'stable_ruang_id',
      'stable_physical_room_id',
      'created_at',
      'updated_at',
    ],
    GURU: ['id_siswa', 'nama', 'kelas', 'status'],
    PENGAWAS: [
      'id_siswa',
      'nama',
      'kelas',
      'status',
      'stable_ruang_id',
      'stable_physical_room_id',
    ],
    SISWA: [
      'id_siswa',
      'nama',
      'kelas',
      'username',
      'status',
      'credential_state',
      'stable_ruang_id',
      'stable_physical_room_id',
    ],
  },
  proctors_directory: {
    ADMIN: [
      'id_pengawas',
      'nama',
      'username',
      'status',
      'credential_state',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'staff_nip',
      'identity_status',
      'initial_pin_printed_at',
      'created_at',
      'updated_at',
    ],
    GURU: ['id_pengawas', 'nama', 'is_teacher', 'is_proctor', 'assigned_mapel', 'status'],
    PENGAWAS: ['id_pengawas', 'nama', 'is_teacher', 'is_proctor', 'status'],
    SISWA: [],
  },
};

const WRITE_FIELD_ALLOWLISTS: Record<
  'account_provision' | 'account_status_update' | 'staff_capabilities_update',
  Partial<Record<ApprovedAppRole, readonly string[]>>
> = {
  account_provision: {
    ADMIN: [
      'role',
      'entity_id',
      'nama',
      'username',
      'email',
      'kelas',
      'nis',
      'initial_password',
      'must_change_password',
      'mark_pin_printed',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'staff_nip',
      'confirm_action',
      'reauth_password',
      'idempotency_key',
    ],
  },
  account_status_update: {
    ADMIN: ['target_user_id', 'active', 'confirm_action', 'reauth_password', 'idempotency_key'],
  },
  staff_capabilities_update: {
    ADMIN: [
      'id_pengawas',
      'is_teacher',
      'is_proctor',
      'assigned_mapel',
      'staff_nip',
      'confirm_action',
      'reauth_password',
      'idempotency_key',
    ],
  },
};

export function resolveAllowedSelectColumns(
  resource: keyof typeof READ_COLUMN_ALLOWLISTS,
  role: ApprovedAppRole,
  requestedSelect?: string
): string[] {
  const allowed = READ_COLUMN_ALLOWLISTS[resource][role] ?? [];
  if (allowed.length === 0) {
    throw new AuthServiceError(
      'FORBIDDEN_RESOURCE',
      403,
      `Peran ${role} tidak diizinkan membaca sumber daya ${resource}.`
    );
  }

  if (!requestedSelect || !requestedSelect.trim()) {
    return [...allowed];
  }

  const parts = requestedSelect
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (parts.length === 0 || parts.includes('*')) {
    throw new AuthServiceError(
      'WILDCARD_SELECT_FORBIDDEN',
      403,
      'Permintaan kolom wildcard (*) tidak diizinkan; gunakan daftar kolom terizin.'
    );
  }

  const allowedSet = new Set(allowed);
  const validated: string[] = [];
  for (const col of parts) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(col)) {
      throw new AuthServiceError('INVALID_COLUMN_NAME', 400, `Nama kolom tidak valid: ${col}`);
    }
    const lower = col.toLowerCase();
    if (SENSITIVE_FORBIDDEN_COLUMNS.has(lower) || !allowedSet.has(lower)) {
      throw new AuthServiceError(
        'FORBIDDEN_COLUMN',
        403,
        `Akses kolom "${col}" pada ${resource} ditolak untuk peran ${role}.`
      );
    }
    if (!validated.includes(lower)) {
      validated.push(lower);
    }
  }

  return validated;
}

export function assertAllowedWritePayload(
  resource: keyof typeof WRITE_FIELD_ALLOWLISTS,
  role: ApprovedAppRole,
  payload: Record<string, unknown>
): void {
  const allowed = WRITE_FIELD_ALLOWLISTS[resource][role];
  if (!allowed || allowed.length === 0) {
    throw new AuthServiceError(
      'FORBIDDEN',
      403,
      `Peran ${role} tidak diizinkan melakukan mutasi ${resource}.`
    );
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(payload)) {
    if (!allowedSet.has(key)) {
      throw new AuthServiceError(
        'MASS_ASSIGNMENT_FORBIDDEN',
        403,
        `Kolom mutasi "${key}" pada ${resource} ditolak (mass-assignment protection).`
      );
    }
  }
}

export function projectRowByAllowlist<T extends Record<string, unknown>>(
  row: T,
  allowedColumns: readonly string[]
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const col of allowedColumns) {
    if (SENSITIVE_FORBIDDEN_COLUMNS.has(col.toLowerCase())) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(row, col)) {
      projected[col] = row[col];
    }
  }
  return projected;
}

/**
 * SL4 Gateway Preparation Contract (CF-01 + CF-04 + SAS):
 * All subsequent SL4 REST and RPC routes MUST wrap PostgreSQL access via
 * `withVerifiedSessionDbContext` and enforce explicit per-role read/write
 * column allowlists before returning any row to clients.
 */
export const SL4_GATEWAY_AUTH_CONTRACT = Object.freeze({
  requiresActiveVerifiedSession: true,
  transactionBoundaryLockSupported: true,
  enforcesAccountEnvIsolation: true,
  neverExposeColumns: [...SENSITIVE_FORBIDDEN_COLUMNS],
});
