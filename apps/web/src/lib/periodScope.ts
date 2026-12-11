import { queryInsforgeRecords } from '@/lib/insforge';

export interface ActiveExamPeriodMeta {
  period_id: string;
  nama_periode: string;
  academic_year: string;
  semester: 'GANJIL' | 'GENAP' | 'LAINNYA';
  exam_type: string;
  start_date: string | null;
  end_date: string | null;
  is_current: boolean;
  status: 'DRAFT' | 'AKTIF' | 'ARSIP';
}

export type AuthoritativeReadinessStatus =
  | 'READY'
  | 'INCOMPLETE'
  | 'BLOCKED'
  | 'NOT_VERIFIED'
  | 'NOT_APPLICABLE';

export interface AuthoritativeReadinessIssue {
  issue_id: string;
  issue_type: string;
  severity: 'BLOCKER' | 'WARNING';
  scope: 'DAY_1' | 'PERIOD';
  exam_date: string | null;
  is_first_day: boolean;
  sesi_id: string | null;
  kode_sesi: string | null;
  nama_sesi: string | null;
  grade: string | null;
  rombel: string | null;
  subject: string | null;
  paket_id: string | null;
  ruang_id: string | null;
  kode_ruang: string | null;
  nama_ruang: string | null;
  expected_count: number;
  actual_count: number;
  missing_count: number;
  message_id: string;
  route: string;
  filters: Record<string, string>;
}

export interface AuthoritativeRombelReadiness {
  grade: string;
  rombel: string;
  expected_students: number;
  active_accounts: number;
  expected_participants: number;
  actual_participants: number;
  missing_participants: number;
  first_day_expected: number;
  first_day_actual: number;
  blocker_count: number;
  completion_pct: number;
  status: AuthoritativeReadinessStatus;
  placement_groups?: string[];
  physical_rooms?: string[];
}

export interface AuthoritativeGradeReadiness {
  grade: string;
  expected_students?: number;
  expected_participants: number;
  actual_participants: number;
  missing_participants: number;
  expected_packages: number;
  actual_packages: number;
  blocker_count: number;
  completion_pct: number;
  is_fully_ready: boolean;
  status: AuthoritativeReadinessStatus;
  rombels: AuthoritativeRombelReadiness[];
}

export interface AuthoritativeSessionReadiness {
  sesi_id: string;
  kode_sesi: string;
  nama_sesi: string;
  exam_date: string;
  is_first_day: boolean;
  jam_mulai: string;
  jam_selesai: string;
  status: string;
  has_valid_token: boolean;
  expected_participants: number;
  actual_participants: number;
  blocker_count: number;
  is_fully_ready: boolean;
}

export interface AuthoritativeDateReadiness {
  exam_date: string;
  is_first_day: boolean;
  sessions_count: number;
  expected_participants: number;
  actual_participants: number;
  blocker_count: number;
  is_fully_ready: boolean;
}

export interface AuthoritativePhysicalRoomReadiness {
  physical_room_id: string;
  room_number: number;
  kode_ruang_fisik: string;
  nama_ruang_fisik: string;
  kapasitas_fisik: number;
  kapasitas_status: 'PROVISIONAL_FROM_GROUPS' | 'ADMIN_VERIFIED' | string;
  status: string;
  group_a_ruang_id: string | null;
  group_a_kode: string | null;
  group_a_nama: string | null;
  group_a_students: number;
  group_a_rombels: string[];
  group_b_ruang_id: string | null;
  group_b_kode: string | null;
  group_b_nama: string | null;
  group_b_students: number;
  group_b_rombels: string[];
  grades: string[];
  unique_students: number;
  peak_concurrent_seats: number;
  peak_allocated_seats: number;
  min_remaining_physical_seats: number;
  cumulative_placements: number;
  active_sessions_used: number;
  unused_sessions_count: number;
  has_manual_allocation: boolean;
  overcapacity_slots: number;
  blocker_count: number;
}

export interface AuthoritativePlacementGroupReadiness {
  ruang_id: string;
  kode_ruang: string;
  nama_ruang: string;
  group_slot: string | null;
  physical_room_id: string | null;
  nama_ruang_fisik: string | null;
  physical_capacity: number;
  kapasitas: number;
  primary_rombel: string | null;
  primary_grade: string | null;
  unique_students: number;
  status: string;
  peak_required_seats: number;
  peak_allocated_seats: number;
  peak_concurrent_seats: number;
  min_remaining_physical_seats: number;
  cumulative_placements: number;
  active_sessions_used: number;
  has_manual_allocation: boolean;
  overcapacity_slots: number;
  blocker_count: number;
}

export interface AuthoritativePhysicalRoomSessionSlot {
  sesi_id: string;
  kode_sesi: string;
  nama_sesi: string;
  exam_date: string;
  jam_mulai: string;
  jam_selesai: string;
  physical_room_id: string;
  kode_ruang_fisik: string;
  nama_ruang_fisik: string;
  kapasitas_status: string;
  physical_capacity: number;
  group_a_ruang_id: string | null;
  group_a_nama: string | null;
  group_a_required: number;
  group_b_ruang_id: string | null;
  group_b_nama: string | null;
  group_b_required: number;
  required_seats: number;
  allocated_seats: number;
  allocation_mode: 'AUTO' | 'MANUAL';
  remaining_physical_seats: number;
  over_physical_seats: number;
  allocation_deficit_seats: number;
  concurrent_window_seats: number;
  is_overcapacity: boolean;
  is_intentionally_unused: boolean;
  effective_proctor_count: number;
  assigned_proctors: Array<{
    id_pengawas: string;
    nama: string;
    ruang_id: string;
    nama_kelompok: string;
  }>;
}

export interface AuthoritativeReadinessReport {
  available: boolean;
  period: {
    period_id: string;
    nama_periode: string;
    academic_year: string;
    semester: string;
    exam_type: string;
  } | null;
  methodology: string;
  overall: {
    status: AuthoritativeReadinessStatus;
    completion_pct: number;
    is_fully_ready: boolean;
    blocker_count: number;
    expected_participants: number;
    actual_participants: number;
    expected_packages: number;
    actual_packages: number;
    expected_sessions: number;
    actual_sessions: number;
    expected_proctor_slots: number;
    actual_proctor_slots: number;
    expected_accounts: number;
    actual_accounts: number;
    expected_proctors?: number;
    ready_proctors?: number;
    capacity_violations: number;
    schedule_conflicts: number;
    pending_activation_accounts: number;
    total_physical_capacity?: number;
    total_cumulative_placements?: number;
    peak_concurrent_required_seats?: number;
    physical_rooms_count?: number;
    placement_groups_count?: number;
    rombel_count?: number;
    unique_students_placed?: number;
    expected_physical_room_slots?: number;
    actual_physical_room_slots?: number;
    unused_physical_room_slots?: number;
    total_proctor_assignment_records?: number;
  };
  first_day: {
    exam_date: string | null;
    status: AuthoritativeReadinessStatus;
    completion_pct: number;
    is_fully_ready: boolean;
    blocker_count: number;
    expected_participants: number;
    actual_participants: number;
    expected_sessions: number;
    actual_sessions: number;
    expected_packages: number;
    actual_packages: number;
    expected_proctor_slots: number;
    actual_proctor_slots: number;
    sessions: AuthoritativeSessionReadiness[];
  };
  by_grade: AuthoritativeGradeReadiness[];
  by_rombel: AuthoritativeRombelReadiness[];
  by_date: AuthoritativeDateReadiness[];
  by_session: AuthoritativeSessionReadiness[];
  by_subject: Array<{
    subject: string;
    grades: string[];
    expected_packages: number;
    actual_packages: number;
    blocker_count: number;
    status: AuthoritativeReadinessStatus;
  }>;
  by_room: Array<{
    ruang_id: string;
    kode_ruang: string;
    nama_ruang: string;
    kapasitas: number;
    physical_capacity?: number;
    status: string;
    peak_required_seats?: number;
    peak_allocated_seats?: number;
    peak_concurrent_seats?: number;
    min_remaining_physical_seats?: number;
    cumulative_placements?: number;
    active_sessions_used?: number;
    has_manual_allocation?: boolean;
    overcapacity_slots?: number;
    blocker_count: number;
    physical_room_id?: string | null;
    nama_ruang_fisik?: string | null;
    group_slot?: string | null;
    primary_rombel?: string | null;
    primary_grade?: string | null;
    unique_students?: number;
  }>;
  by_physical_room?: AuthoritativePhysicalRoomReadiness[];
  by_placement_group?: AuthoritativePlacementGroupReadiness[];
  room_session_slots?: AuthoritativeRoomSessionSlot[];
  physical_room_session_slots?: AuthoritativePhysicalRoomSessionSlot[];
  issues: AuthoritativeReadinessIssue[];
}

export interface AuthoritativeRoomSessionSlot {
  sesi_id: string;
  kode_sesi: string;
  nama_sesi: string;
  exam_date: string;
  jam_mulai: string;
  jam_selesai: string;
  ruang_id: string;
  kode_ruang: string;
  nama_ruang: string;
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  group_slot?: string | null;
  physical_capacity: number;
  required_seats: number;
  allocated_seats: number;
  allocation_mode: 'AUTO' | 'MANUAL';
  remaining_physical_seats: number;
  over_physical_seats: number;
  allocation_deficit_seats: number;
  concurrent_window_seats: number;
  is_overcapacity: boolean;
  active_proctor_count: number;
  notes: string | null;
}

/**
 * Fetches the active current operational examination period dynamically (never hardcoded).
 * Safely degrades to `null` in isolated unit-test environments without mocked `exam_periods`.
 */
export async function fetchAllExamPeriods(
  accessToken: string
): Promise<ActiveExamPeriodMeta[]> {
  try {
    const periods = await queryInsforgeRecords<ActiveExamPeriodMeta>(
      'exam_periods?select=period_id,nama_periode,academic_year,semester,exam_type,start_date,end_date,is_current,status&order=start_date.desc,period_id.asc',
      accessToken
    );
    return [...periods].sort((a, b) => Number(b.is_current) - Number(a.is_current));
  } catch {
    return [];
  }
}

export async function fetchCurrentExamPeriod(
  accessToken: string
): Promise<ActiveExamPeriodMeta | null> {
  try {
    const rows = await queryInsforgeRecords<ActiveExamPeriodMeta>(
      'exam_periods?select=period_id,nama_periode,academic_year,semester,exam_type,start_date,end_date,is_current,status&is_current=eq.true&limit=1',
      accessToken
    );
    if (Array.isArray(rows) && rows.length > 0 && rows[0]?.period_id) {
      return rows[0];
    }
  } catch {
    // Graceful fallback when running against mock test fixtures or before table availability
  }
  return null;
}

/**
 * Excludes records explicitly belonging to a non-current historical/trial period while
 * preserving unattributed synthetic test mocks when `currentPeriodId` or `row.period_id` is absent.
 */
export function filterRowsByCurrentPeriod<T extends { period_id?: string | null }>(
  rows: T[],
  currentPeriodId: string | null | undefined,
  mode: 'ACTIVE_ONLY' | 'LEGACY_ONLY' | 'ALL' = 'ACTIVE_ONLY'
): T[] {
  if (mode === 'ALL' || !currentPeriodId) return rows;
  return rows.filter((row) => {
    const pid = row.period_id ? String(row.period_id).trim() : '';
    if (!pid) {
      return mode === 'ACTIVE_ONLY';
    }
    return mode === 'ACTIVE_ONLY' ? pid === currentPeriodId : pid !== currentPeriodId;
  });
}
