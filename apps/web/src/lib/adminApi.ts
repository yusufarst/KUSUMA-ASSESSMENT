import { callAuthoritativeReadinessRpc, callDashboardReadinessRpc, clearInFlightAdminReadinessRequests, type DashboardReadinessReport } from '@/lib/adminReadinessRequests';
import {
  compareClassesCanonically,
  compareGroupRoomsNumerically,
  compareNaturalText,
  comparePhysicalRoomsNumerically,
  compareSessionsChronologically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import {
  INSFORGE_PUBLIC_CONFIG,
  InsforgeApiError,
  callAuthResolveEdge,
  callInsforgeRpc,
  fetchAllInsforgeRecords,
  fetchWithSingleFlightAuthRetry,
  mutateInsforgeRecords,
  queryInsforgeRecords,
  queryInsforgeRecordsWithCount,
  throwApiErrorFromResponse,
} from '@/lib/insforge';
import {
  normalizeAnswerKeyClient,
  sanitizeOptionText,
  sanitizeQuestionHtml,
  validateQuestionDraft,
} from '@/lib/questionSanitizer';
import {
  fetchCurrentExamPeriod,
  filterRowsByCurrentPeriod,
} from '@/lib/periodScope';
import type {
  AuthoritativePhysicalRoomSessionSlot,
  AuthoritativeReadinessReport,
  AuthoritativeRoomSessionSlot,
} from '@/lib/periodScope';
import type { AuthSession, QuestionType } from '@/types/domain';

export type CredentialState =
  | 'PENDING_MIGRATION'
  | 'PROVISIONED'
  | 'PIN_PRINTED'
  | 'ACTIVE'
  | 'LOCKED';

export interface AdminStudentRecord {
  id: string;
  auth_user_id?: string | null;
  id_siswa: string;
  nis: string | null;
  nama: string;
  kelas: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credential_state: CredentialState;
  initial_pin_printed_at: string | null;
  has_linked_auth: boolean;
  created_at: string;
  updated_at: string;
}

export interface AdminProctorRecord {
  id: string;
  id_pengawas: string;
  nama: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credential_state: CredentialState;
  initial_pin_printed_at: string | null;
  has_linked_auth: boolean;
  is_teacher: boolean;
  is_proctor: boolean;
  assigned_mapel: string[];
  staff_nip: string | null;
  identity_status: 'VERIFIED' | 'NEEDS_REVIEW';
  created_at: string;
  updated_at: string;
}

export interface AdminPhysicalRoomRecord {
  id?: string;
  physical_room_id: string;
  period_id?: string | null;
  room_number: number;
  kode_ruang_fisik: string;
  nama_ruang_fisik: string;
  kapasitas_fisik: number;
  kapasitas_status: 'PROVISIONAL_FROM_GROUPS' | 'ADMIN_VERIFIED' | string;
  group_a_ruang_id: string | null;
  group_b_ruang_id: string | null;
  status: 'AKTIF' | 'NONAKTIF';
  notes?: string | null;
}

export interface AdminRoomRecord {
  id: string;
  ruang_id: string;
  kode_ruang?: string | null;
  period_id?: string | null;
  nama_ruang: string;
  kapasitas: number;
  status: 'AKTIF' | 'NONAKTIF';
  physical_room_id?: string | null;
  kode_ruang_fisik?: string | null;
  nama_ruang_fisik?: string | null;
  group_slot?: 'A' | 'B' | null;
  kode_kelompok?: string | null;
  nama_kelompok?: string | null;
  primary_rombel?: string | null;
  primary_grade?: string | null;
  assigned_participant_count: number;
  peak_session_participant_count?: number;
  active_sessions_used?: number;
  assigned_proctor_count: number;
  active_attempt_count: number;
}

export interface AdminExamSessionRecord {
  id: string;
  sesi_id: string;
  kode_sesi?: string | null;
  period_id?: string | null;
  nama_sesi: string;
  tanggal: string;
  jam_mulai: string;
  jam_selesai: string;
  durasi_menit: number;
  token: string;
  show_score_after_submit: boolean;
  status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
  participant_count: number;
  room_count: number;
  proctor_count: number;
  active_attempt_count: number;
  total_attempt_count: number;
}

export interface AdminParticipantRecord {
  id: string;
  peserta_id: string;
  sesi_id: string;
  id_siswa: string;
  paket_id: string;
  mapel: string;
  ruang_id: string;
  status: 'AKTIF' | 'NONAKTIF';
  pilihan_status: string;
  updated_at?: string | null;
  student_nama: string;
  student_nis: string | null;
  student_kelas: string;
  room_nama: string;
  physical_room_id?: string | null;
  room_fisik_nama?: string | null;
  session_tanggal?: string | null;
  session_jam_mulai?: string | null;
  session_jam_selesai?: string | null;
  session_kode?: string | null;
  session_nama?: string | null;
  has_historical_attempt: boolean;
  attempt_status: string | null;
}

export interface AdminExpectedExamRequirementRecord {
  id: string;
  period_id: string;
  sesi_id: string;
  rombel: string;
  grade?: string | null;
  subject_label: string;
  expected_paket_ids: string[];
  expected_student_count: number;
  status: string;
}

export interface UpdateAdminExamParticipantInput {
  pesertaId: string;
  targetSesiId: string;
  targetRuangId: string;
  targetPaketId?: string | null;
  targetStatus: 'AKTIF' | 'NONAKTIF';
  reason: string;
  expectedUpdatedAt?: string | null;
}

export interface UpdateAdminExamParticipantResult {
  updated: boolean;
  peserta_id: string;
  id_siswa: string;
  student_nama: string;
  student_kelas: string;
  before: {
    sesi_id: string;
    ruang_id: string;
    paket_id: string;
    mapel: string;
    status: string;
  };
  after: {
    sesi_id: string;
    ruang_id: string;
    paket_id: string;
    mapel: string;
    status: string;
  };
  reason: string;
  updated_at: string;
  physical_room_id: string | null;
  room_fisik_nama: string;
  room_nama: string;
}

export interface AdminPracticeAssignmentRecord {
  id: string;
  id_penugasan: string;
  id_siswa: string;
  paket_id: string;
  status: 'AKTIF' | 'NONAKTIF';
  student_nama: string;
  student_kelas: string;
  package_name: string;
}

export interface AdminOfficialProctorAssignmentRecord {
  id: string;
  id_penugasan: string;
  sesi_id: string;
  id_pengawas: string;
  ruang_id: string;
  status: 'AKTIF' | 'NONAKTIF';
  proctor_nama: string;
  session_nama: string;
  room_nama: string;
  physical_room_id?: string | null;
  room_fisik_nama?: string | null;
}

export interface AdminPracticeProctorAssignmentRecord {
  id: string;
  id_penugasan: string;
  id_pengawas: string;
  paket_id: string;
  kelas: string;
  status: 'AKTIF' | 'NONAKTIF';
  proctor_nama: string;
  package_name: string;
}

export interface AdminQuestionPackageRecord {
  id: string;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  deskripsi: string;
  durasi_menit: number;
  mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
  show_score_after_submit: boolean;
  allow_practice_review?: boolean;
  status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
  period_id?: string | null;
  grade?: string | null;
  academic_year?: string | null;
  semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
  exam_type?: string | null;
  package_variant?: string | null;
  active_question_count: number;
  total_question_count: number;
  active_attempt_count: number;
  total_attempt_count: number;
}

export interface AdminQuestionRecord {
  id: string;
  package_id: string;
  paket_id: string;
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  media_keys: string[];
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  pembahasan?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminQuestionUpsertInput {
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  pembahasan?: string | null;
  media_keys?: string[];
  pendingMediaAssets?: import('./smartImport/types').SmartImportMediaAsset[];
}

export interface AdminQuestionPackageListPayload {
  packageMeta: AdminQuestionPackageRecord | null;
  questions: AdminQuestionRecord[];
  activeAttemptCount: number;
}

export interface AdminPackagesPaginatedResult {
  rows: AdminQuestionPackageRecord[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  activePeriodId: string | null;
  facets: {
    totalForGradeTabs: number;
    gradeCounts: { X: number; XI: number; XII: number; UMUM: number };
    statusCounts: { ALL: number; AKTIF: number; DRAFT: number; NONAKTIF: number };
    distinctMapel: string[];
  };
}

export interface AdminQuestionsPaginatedResult {
  packageMeta: AdminQuestionPackageRecord | null;
  rows: AdminQuestionRecord[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  activeAttemptCount: number;
  summary: {
    totalInPackage: number;
    activeQuestionCount: number;
    inactiveQuestionCount: number;
    maxUrutan: number;
  };
}

export interface AdminBulkImportResult {
  committedCount: number;
  mode: 'MERGE_UPSERT' | 'REPLACE_PACKAGE';
  batchCount: number;
}

export interface AdminSchoolSettingRecord {
  key: string;
  value: string;
  description: string | null;
  updated_at: string;
}

export interface AdminReadinessSummary {
  activePackagesCount: number;
  activeQuestionsCount: number;
  activeRoomsCount: number;
  physicalRoomsCount?: number;
  placementGroupsCount?: number;
  rombelCount?: number;
  totalRoomCapacity: number;
  activeSessionsCount: number;
  totalPeriodSessionsCount?: number;
  readyActiveSessionsCount: number;
  draftSessionsCount: number;
  inactiveSessionsCount?: number;
  activeParticipantsCount: number;
  activeProctorAssignmentsCount: number;
  activeStudentsCount: number;
  totalStudentsCount: number;
  activeProctorsCount: number;
  activeTeachersCount: number;
  activeStaffCount: number;
  activeAdminsCount: number;
  pendingActivationCount: number;
  currentPeriodId?: string | null;
  currentPeriodLabel?: string | null;
  authoritative?: AuthoritativeReadinessReport | null;
}

export interface PaginatedResult<T> {
  rows: T[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export const PROTECTED_SCHOOL_SETTING_KEYS = new Set([
  'auth_first_admin_bootstrapped',
  'exam_media_storage_enabled',
]);

export const ALLOWED_SCHOOL_SETTING_KEYS = [
  'nama_sekolah',
  'npsn',
  'alamat',
  'tahun',
  'kepala',
  'nip_kepala',
  'waka',
  'nip_waka',
  'school_motto',
  'exam_checkin_lead_minutes',
  'min_proctors_per_physical_room',
  'allow_teacher_results_during_active_period',
  'allow_student_self_print_exam_card',
  'school_announcements_enabled',
  'default_kkm_threshold',
] as const;

export type AllowedSchoolSettingKey = (typeof ALLOWED_SCHOOL_SETTING_KEYS)[number];

const ALLOWED_KEY_SET = new Set<string>(ALLOWED_SCHOOL_SETTING_KEYS);

export function isProtectedSchoolSettingKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return (
    PROTECTED_SCHOOL_SETTING_KEYS.has(normalized) ||
    normalized.startsWith('auth_') ||
    normalized.startsWith('exam_media_') ||
    !ALLOWED_KEY_SET.has(normalized)
  );
}

export function assertAdminLiveSession(session: AuthSession | null): string {
  if (!session || session.mode !== 'INSFORGE_LIVE' || session.role !== 'ADMIN' || !session.accessToken) {
    throw new InsforgeApiError({
      status: 403,
      code: 'ADMIN_SESSION_REQUIRED',
      userMessage: 'Sesi Administrator aktif diperlukan untuk mengubah data sekolah.',
      recoveryHint: 'Masuk ulang menggunakan akun Administrator yang sah.',
      isAuthExpired: false,
    });
  }
  return session.accessToken;
}

export function extractAdminErrorInfo(err: unknown): { title: string; hint: string } {
  if (err instanceof InsforgeApiError) {
    return {
      title: err.userMessage,
      hint: err.recoveryHint,
    };
  }
  if (err instanceof Error) {
    return {
      title: err.message,
      hint: 'Periksa kembali koneksi dan isian formulir lalu coba lagi.',
    };
  }
  return {
    title: 'Terjadi kesalahan saat memproses permintaan.',
    hint: 'Tunggu beberapa saat lalu ulangi tindakan.',
  };
}

export function validatePasswordStrengthClient(password: string): boolean {
  return password.length >= 8 && /[0-9]/.test(password);
}

export function generateCompliantTemporaryPassword(prefix = 'MasV4'): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 255);
    }
  }
  let suffix = '';
  for (const b of bytes) {
    suffix += chars[b % chars.length];
  }
  return `${prefix}-${suffix}9`;
}

function sanitizePostgrestSearchTerm(raw: string): string {
  return raw.trim().replace(/[(),*]/g, '');
}

function makeScopedId(prefix: string, suffixSeed: string): string {
  const cleanSeed = suffixSeed
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 20);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 6).toUpperCase()
      : Math.random().toString(36).slice(2, 8).toUpperCase();
  return `${prefix}-${cleanSeed || 'ITEM'}-${rand}`;
}

// ============================================================================
// 1. Readiness Summary (Admin Prep 4-Step Checklist)
// ============================================================================

export { callAuthoritativeReadinessRpc, clearInFlightAdminReadinessRequests, getTokenSubjectKey } from '@/lib/adminReadinessRequests';

export type AdminDashboardReadinessSummary = Pick<AdminReadinessSummary,
  'activeRoomsCount' | 'totalRoomCapacity' | 'activeQuestionsCount' | 'activeStaffCount' | 'currentPeriodId'> & {
  authoritative: DashboardReadinessReport;
};

function startAdminDashboardReads(accessToken: string) {
  return {
    questions: queryInsforgeRecordsWithCount<{ id: string }>(
      'questions?select=id&status=eq.AKTIF&archived_at=is.null&limit=1', accessToken
    ),
    staff: queryInsforgeRecordsWithCount<{ id_pengawas: string }>(
      'proctors?select=id_pengawas&status=eq.AKTIF&limit=1', accessToken
    ),
  };
}

export async function fetchAdminDashboardReadiness(accessToken: string): Promise<AdminDashboardReadinessSummary | AdminReadinessSummary> {
  const reads = startAdminDashboardReads(accessToken);
  const [authoritative, questions, staff, rooms] = await Promise.all([
    callDashboardReadinessRpc(accessToken), reads.questions, reads.staff,
    queryInsforgeRecordsWithCount<{ ruang_id: string }>(
      'rooms?select=ruang_id&status=eq.AKTIF&archived_at=is.null&limit=1', accessToken
    ),
  ]);
  if (!authoritative?.available || !authoritative.period?.period_id ||
      typeof authoritative.overall.total_physical_capacity !== 'number') {
    return fetchAdminReadinessSummary(accessToken, reads, authoritative?.available
      ? callAuthoritativeReadinessRpc(accessToken) : Promise.resolve(null));
  }
  return {
    authoritative,
    activeQuestionsCount: questions.totalCount,
    activeStaffCount: staff.totalCount,
    activeRoomsCount: rooms.totalCount,
    currentPeriodId: authoritative.period.period_id,
    totalRoomCapacity: authoritative.overall.total_physical_capacity,
  };
}

export async function fetchAdminReadinessSummary(
  accessToken: string,
  reads = startAdminDashboardReads(accessToken),
  authoritativeRead = callAuthoritativeReadinessRpc(accessToken)
): Promise<AdminReadinessSummary> {
  const [
    currentPeriod,
    authoritative,
    packagesRes,
    questionsRes,
    physicalRoomsRes,
    roomsRes,
    sessionsRes,
    participantsRes,
    proctorAssignRes,
    studentsRes,
    allStudentsRes,
    proctorsRes,
    teachersRes,
    staffRes,
    adminsRes,
    pendingRolesRes,
  ] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    authoritativeRead,
    queryInsforgeRecordsWithCount<{ paket_id: string }>(
      'question_packages?select=paket_id&status=eq.AKTIF&archived_at=is.null&limit=1',
      accessToken
    ),
    reads.questions,
    queryInsforgeRecordsWithCount<{ physical_room_id: string; kapasitas_fisik: number }>(
      'physical_rooms?select=physical_room_id,kapasitas_fisik&status=eq.AKTIF&archived_at=is.null&limit=100',
      accessToken
    ).catch(() => ({ rows: [], totalCount: 0 })),
    queryInsforgeRecordsWithCount<{ ruang_id: string; kapasitas: number }>(
      'rooms?select=ruang_id,kapasitas&status=eq.AKTIF&archived_at=is.null&limit=500',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{
      sesi_id: string;
      status: 'AKTIF' | 'DRAFT' | 'NONAKTIF' | 'SELESAI';
      period_id?: string | null;
    }>(
      'exam_sessions?select=sesi_id,status,period_id&archived_at=is.null&limit=500',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ peserta_id: string }>(
      'exam_participants?select=peserta_id&status=eq.AKTIF&archived_at=is.null&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ id_penugasan: string }>(
      'proctor_session_assignments?select=id_penugasan&status=eq.AKTIF&archived_at=is.null&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ id_siswa: string }>(
      'students?select=id_siswa&status=eq.AKTIF&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ id_siswa: string }>(
      'students?select=id_siswa&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ id_pengawas: string }>(
      'proctors?select=id_pengawas&status=eq.AKTIF&is_proctor=eq.true&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ id_pengawas: string }>(
      'proctors?select=id_pengawas&status=eq.AKTIF&is_teacher=eq.true&limit=1',
      accessToken
    ),
    reads.staff,
    queryInsforgeRecordsWithCount<{ user_id: string }>(
      'user_roles?select=user_id&role=eq.ADMIN&active=eq.true&limit=1',
      accessToken
    ),
    queryInsforgeRecordsWithCount<{ user_id: string }>(
      'user_roles?select=user_id&active=eq.true&must_change_password=eq.true&limit=1',
      accessToken
    ),
  ]);

  const validAuth = authoritative && authoritative.available ? authoritative : null;
  const physicalRoomsCapacity = physicalRoomsRes.rows.reduce(
    (sum, r) => sum + (Number.isFinite(r.kapasitas_fisik) ? Number(r.kapasitas_fisik) : 0),
    0
  );
  const groupRoomCapacityFallback = roomsRes.rows.reduce(
    (sum, r) => sum + (Number.isFinite(r.kapasitas) ? Number(r.kapasitas) : 0),
    0
  );
  const totalRoomCapacity =
    validAuth?.overall.total_physical_capacity ??
    (physicalRoomsRes.totalCount > 0 ? physicalRoomsCapacity : groupRoomCapacityFallback);
  const activePeriodId = currentPeriod?.period_id ?? validAuth?.period?.period_id ?? null;
  const periodScopedSessions = filterRowsByCurrentPeriod(
    sessionsRes.rows,
    activePeriodId,
    'ACTIVE_ONLY'
  );
  const readyActiveSessionsCount = periodScopedSessions.filter((s) => s.status === 'AKTIF').length;
  const draftSessionsCount = periodScopedSessions.filter((s) => s.status === 'DRAFT').length;
  const inactiveSessionsCount = periodScopedSessions.filter(
    (s) => s.status === 'NONAKTIF' || s.status === 'SELESAI'
  ).length;
  const scheduledReadyOrDraftCount = readyActiveSessionsCount + draftSessionsCount;
  const totalPeriodSessionsCount = Math.max(
    periodScopedSessions.length,
    validAuth?.overall.actual_sessions ?? 0
  );

  return {
    activePackagesCount: validAuth?.overall.actual_packages ?? packagesRes.totalCount,
    activeQuestionsCount: questionsRes.totalCount,
    activeRoomsCount: roomsRes.totalCount,
    physicalRoomsCount: validAuth?.overall.physical_rooms_count ?? (physicalRoomsRes.totalCount || undefined),
    placementGroupsCount: validAuth?.overall.placement_groups_count ?? roomsRes.totalCount,
    rombelCount: validAuth?.overall.rombel_count,
    totalRoomCapacity,
    activeSessionsCount: validAuth?.overall.actual_sessions ?? (scheduledReadyOrDraftCount || periodScopedSessions.length),
    totalPeriodSessionsCount,
    readyActiveSessionsCount,
    draftSessionsCount,
    inactiveSessionsCount,
    activeParticipantsCount: validAuth?.overall.actual_participants ?? participantsRes.totalCount,
    activeProctorAssignmentsCount: validAuth?.overall.actual_proctor_slots ?? proctorAssignRes.totalCount,
    activeStudentsCount: studentsRes.totalCount,
    totalStudentsCount: allStudentsRes.totalCount,
    activeProctorsCount: proctorsRes.totalCount,
    activeTeachersCount: teachersRes.totalCount,
    activeStaffCount: staffRes.totalCount,
    activeAdminsCount: adminsRes.totalCount,
    pendingActivationCount: pendingRolesRes.totalCount,
    currentPeriodId: currentPeriod?.period_id ?? validAuth?.period?.period_id ?? null,
    currentPeriodLabel: currentPeriod?.nama_periode ?? validAuth?.period?.nama_periode ?? null,
    authoritative: validAuth,
  };
}

export interface MatrixSlotGroupBreakdown {
  ruang_id: string;
  participantCount: number;
  distinctStudentIds: number;
  subjects: string[];
  packages: Array<{
    paket_id: string;
    nama_paket: string;
    mapel: string;
    count: number;
  }>;
}

export async function fetchAdminMatrixSlotGroupBreakdown(
  accessToken: string,
  sesiId: string,
  groupIds: string[]
): Promise<Record<string, MatrixSlotGroupBreakdown>> {
  const cleanIds = Array.from(new Set(groupIds.map((g) => g.trim()).filter(Boolean)));
  if (!sesiId || cleanIds.length === 0) return {};

  const inExpr = cleanIds.map((g) => encodeURIComponent(g)).join(',');
  const [partRows, pkgRows] = await Promise.all([
    queryInsforgeRecords<{
      id_siswa: string;
      ruang_id: string;
      paket_id: string;
      mapel: string;
    }>(
      `exam_participants?select=id_siswa,ruang_id,paket_id,mapel&sesi_id=eq.${encodeURIComponent(sesiId)}&ruang_id=in.(${inExpr})&archived_at=is.null&status=eq.AKTIF&limit=500`,
      accessToken
    ),
    queryInsforgeRecords<{
      paket_id: string;
      nama_paket: string;
      mapel: string;
    }>('question_packages?select=paket_id,nama_paket,mapel&archived_at=is.null&limit=500', accessToken).catch(
      () => []
    ),
  ]);

  const pkgById = new Map(pkgRows.map((p) => [p.paket_id, p]));
  const grouped = new Map<
    string,
    {
      students: Set<string>;
      count: number;
      subjects: Set<string>;
      packages: Map<string, { paket_id: string; nama_paket: string; mapel: string; count: number }>;
    }
  >();

  for (const gid of cleanIds) {
    grouped.set(gid, {
      students: new Set(),
      count: 0,
      subjects: new Set(),
      packages: new Map(),
    });
  }

  for (const row of partRows) {
    const bucket = grouped.get(row.ruang_id);
    if (!bucket) continue;
    bucket.count += 1;
    if (row.id_siswa) bucket.students.add(row.id_siswa);
    const meta = pkgById.get(row.paket_id);
    const resolvedMapel = row.mapel || meta?.mapel || '-';
    if (resolvedMapel && resolvedMapel !== '-') bucket.subjects.add(resolvedMapel);
    const prevPkg = bucket.packages.get(row.paket_id);
    if (prevPkg) {
      prevPkg.count += 1;
    } else {
      bucket.packages.set(row.paket_id, {
        paket_id: row.paket_id,
        nama_paket: meta?.nama_paket || row.paket_id,
        mapel: resolvedMapel,
        count: 1,
      });
    }
  }

  const out: Record<string, MatrixSlotGroupBreakdown> = {};
  for (const [gid, bucket] of grouped.entries()) {
    out[gid] = {
      ruang_id: gid,
      participantCount: bucket.count,
      distinctStudentIds: bucket.students.size,
      subjects: Array.from(bucket.subjects).sort((a, b) => a.localeCompare(b, 'id')),
      packages: Array.from(bucket.packages.values()).sort((a, b) =>
        a.paket_id.localeCompare(b.paket_id, 'id')
      ),
    };
  }
  return out;
}

// ============================================================================
// 2. Students Administration
// ============================================================================

interface RawStudentDbRow {
  id: string;
  auth_user_id: string | null;
  id_siswa: string;
  nis: string | null;
  nama: string;
  kelas: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credential_state: CredentialState;
  initial_pin_printed_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function listAdminStudents(
  accessToken: string,
  params: {
    search?: string;
    kelas?: string;
    status?: 'ALL' | 'AKTIF' | 'NONAKTIF';
    page?: number;
    pageSize?: number;
  } = {}
): Promise<PaginatedResult<AdminStudentRecord>> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(50, Math.max(5, params.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const filters: string[] = [
    'select=id,auth_user_id,id_siswa,nis,nama,kelas,username,status,credential_state,initial_pin_printed_at,created_at,updated_at',
    'order=kelas.asc,nama.asc,id_siswa.asc',
    `limit=${pageSize}`,
    `offset=${offset}`,
  ];

  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  if (params.kelas && params.kelas !== 'ALL') {
    filters.push(`kelas=eq.${encodeURIComponent(params.kelas)}`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(`or=(nama.ilike.${q},nis.ilike.${q},id_siswa.ilike.${q},username.ilike.${q},kelas.ilike.${q})`);
  }

  const { rows, totalCount } = await queryInsforgeRecordsWithCount<RawStudentDbRow>(
    `students?${filters.join('&')}`,
    accessToken
  );

  return {
    rows: rows.map((r) => ({
      id: r.id,
      auth_user_id: r.auth_user_id,
      id_siswa: r.id_siswa,
      nis: r.nis,
      nama: r.nama,
      kelas: r.kelas,
      username: r.username,
      status: r.status,
      credential_state: r.credential_state,
      initial_pin_printed_at: r.initial_pin_printed_at,
      has_linked_auth: Boolean(r.auth_user_id),
      created_at: r.created_at,
      updated_at: r.updated_at,
    })),
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export async function listAllAdminStudentsForActivation(
  accessToken: string
): Promise<AdminStudentRecord[]> {
  const rows = await fetchAllInsforgeRecords<RawStudentDbRow>(
    'students?select=id,auth_user_id,id_siswa,nis,nama,kelas,username,status,credential_state,initial_pin_printed_at,created_at,updated_at&order=kelas.asc,nama.asc,id_siswa.asc',
    accessToken,
    500
  );
  return rows.map((r) => ({
    id: r.id,
    id_siswa: r.id_siswa,
    nis: r.nis,
    nama: r.nama,
    kelas: r.kelas,
    username: r.username,
    status: r.status,
    credential_state: r.credential_state,
    initial_pin_printed_at: r.initial_pin_printed_at,
    has_linked_auth: Boolean(r.auth_user_id),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export async function fetchAdminStudentClasses(accessToken: string): Promise<string[]> {
  const rows = await queryInsforgeRecords<{ kelas: string }>(
    'students?select=kelas&order=kelas.asc&limit=500',
    accessToken
  );
  return Array.from(new Set(rows.map((r) => r.kelas.trim()).filter(Boolean))).sort(
    compareClassesCanonically
  );
}

export async function provisionAdminStudent(
  accessToken: string,
  input: {
    id_siswa: string;
    nis: string;
    nama: string;
    kelas: string;
    username: string;
    initial_password: string;
    mark_pin_printed?: boolean;
  }
): Promise<{ entity_id: string; username: string; credential_state: string }> {
  const idSiswa = input.id_siswa.trim();
  const nama = input.nama.trim();
  const kelas = input.kelas.trim();
  const username = input.username.trim();
  const nis = input.nis.trim();

  if (!idSiswa || !nama || !kelas || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'ID Siswa, Nama, Kelas, dan Nama Pengguna wajib diisi.',
      recoveryHint: 'Lengkapi seluruh kolom identitas siswa sebelum menyimpan.',
      isAuthExpired: false,
    });
  }
  if (!validatePasswordStrengthClient(input.initial_password)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'PIN/Kata Sandi awal harus minimal 8 karakter dan mengandung minimal 1 angka.',
      recoveryHint: 'Gunakan tombol Buat PIN Otomatis atau ketik minimal 8 karakter dengan angka.',
      isAuthExpired: false,
    });
  }

  // Duplicate pre-check against id_siswa, username, and nis
  const existingById = await queryInsforgeRecords<{ id_siswa: string }>(
    `students?select=id_siswa&id_siswa=eq.${encodeURIComponent(idSiswa)}&limit=1`,
    accessToken
  );
  if (existingById.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_STUDENT_ID',
      userMessage: `ID Siswa "${idSiswa}" sudah terdaftar.`,
      recoveryHint: 'Gunakan ID Siswa berbeda atau sunting data siswa yang sudah ada.',
      isAuthExpired: false,
    });
  }

  const existingByUsername = await queryInsforgeRecords<{ id_siswa: string }>(
    `students?select=id_siswa&username=ilike.${encodeURIComponent(username)}&limit=1`,
    accessToken
  );
  if (existingByUsername.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_USERNAME',
      userMessage: `Nama pengguna "${username}" sudah dipakai akun siswa lain.`,
      recoveryHint: 'Pilih username unik untuk menghindari bentrok saat masuk.',
      isAuthExpired: false,
    });
  }

  if (nis) {
    const existingByNis = await queryInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&nis=eq.${encodeURIComponent(nis)}&limit=1`,
      accessToken
    );
    if (existingByNis.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'DUPLICATE_NIS',
        userMessage: `NIS "${nis}" sudah terdaftar pada siswa lain.`,
        recoveryHint: 'Periksa kembali nomor NIS agar tidak duplikat.',
        isAuthExpired: false,
      });
    }
  }

  const res = await callAuthResolveEdge<{
    provisioned?: boolean;
    linked_entity_id?: string;
    username?: string;
    credential_state?: string;
  }>(accessToken, {
    action: 'admin_provision',
    role: 'SISWA',
    entity_id: idSiswa,
    nama,
    username,
    kelas,
    nis: nis || null,
    initial_password: input.initial_password,
    must_change_password: true,
    mark_pin_printed: Boolean(input.mark_pin_printed),
  });

  return {
    entity_id: res.linked_entity_id || idSiswa,
    username: res.username || username,
    credential_state: res.credential_state || (input.mark_pin_printed ? 'PIN_PRINTED' : 'PROVISIONED'),
  };
}

export async function updateAdminStudentMetadata(
  accessToken: string,
  idSiswa: string,
  patch: {
    nis: string;
    nama: string;
    kelas: string;
    username: string;
  }
): Promise<void> {
  const nama = patch.nama.trim();
  const kelas = patch.kelas.trim();
  const username = patch.username.trim();
  const nis = patch.nis.trim();

  if (!nama || !kelas || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Nama lengkap, kelas, dan nama pengguna tidak boleh kosong.',
      recoveryHint: 'Isi semua kolom wajib lalu simpan kembali.',
      isAuthExpired: false,
    });
  }

  const dupUser = await queryInsforgeRecords<{ id_siswa: string }>(
    `students?select=id_siswa&username=ilike.${encodeURIComponent(username)}&id_siswa=neq.${encodeURIComponent(idSiswa)}&limit=1`,
    accessToken
  );
  if (dupUser.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_USERNAME',
      userMessage: `Nama pengguna "${username}" sudah digunakan siswa lain.`,
      recoveryHint: 'Gunakan nama pengguna yang berbeda.',
      isAuthExpired: false,
    });
  }

  if (nis) {
    const dupNis = await queryInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&nis=eq.${encodeURIComponent(nis)}&id_siswa=neq.${encodeURIComponent(idSiswa)}&limit=1`,
      accessToken
    );
    if (dupNis.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'DUPLICATE_NIS',
        userMessage: `NIS "${nis}" sudah digunakan siswa lain.`,
        recoveryHint: 'Periksa kembali angka NIS (angka 0 di depan tetap dijaga).',
        isAuthExpired: false,
      });
    }
  }

  await mutateInsforgeRecords(
    `students?id_siswa=eq.${encodeURIComponent(idSiswa)}`,
    'PATCH',
    accessToken,
    {
      nis: nis || null,
      nama,
      kelas,
      username,
    }
  );
}

export async function listFilteredAdminStudentIds(
  accessToken: string,
  params: {
    search?: string;
    kelas?: string;
    status?: 'ALL' | 'AKTIF' | 'NONAKTIF';
  } = {}
): Promise<string[]> {
  const filters: string[] = ['select=id_siswa', 'order=kelas.asc,nama.asc,id_siswa.asc'];
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  if (params.kelas && params.kelas !== 'ALL') {
    filters.push(`kelas=eq.${encodeURIComponent(params.kelas)}`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(
      `or=(nama.ilike.${q},nis.ilike.${q},id_siswa.ilike.${q},username.ilike.${q},kelas.ilike.${q})`
    );
  }
  const rows = await fetchAllInsforgeRecords<{ id_siswa: string }>(
    `students?${filters.join('&')}`,
    accessToken
  );
  return rows.map((r) => r.id_siswa);
}

export async function bulkUpdateAdminStudents(
  accessToken: string,
  input: {
    idSiswas: string[];
    status?: 'AKTIF' | 'NONAKTIF';
    kelas?: string;
  }
): Promise<{ updatedCount: number; skippedInProgressCount: number }> {
  const uniqueIds = Array.from(new Set(input.idSiswas.map((s) => s.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return { updatedCount: 0, skippedInProgressCount: 0 };
  }

  let blockedIds = new Set<string>();
  if (input.status === 'NONAKTIF') {
    const activeAttempts = await fetchAllInsforgeRecords<{ id_siswa: string }>(
      'exam_attempts?select=id_siswa&status=eq.IN_PROGRESS',
      accessToken
    );
    blockedIds = new Set(activeAttempts.map((a) => a.id_siswa));
  }

  const eligibleIds = uniqueIds.filter((id) => !blockedIds.has(id));
  const skippedInProgressCount = uniqueIds.length - eligibleIds.length;
  if (eligibleIds.length === 0) {
    return { updatedCount: 0, skippedInProgressCount };
  }

  const patch: Record<string, unknown> = {};
  if (input.status) patch.status = input.status;
  if (input.kelas && input.kelas.trim()) patch.kelas = input.kelas.trim();

  for (let i = 0; i < eligibleIds.length; i += 50) {
    const chunk = eligibleIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `students?id_siswa=in.(${encodeURIComponent(inExpr)})`,
      'PATCH',
      accessToken,
      patch
    );
  }

  return { updatedCount: eligibleIds.length, skippedInProgressCount };
}

export async function setAdminStudentStatus(
  accessToken: string,
  idSiswa: string,
  status: 'AKTIF' | 'NONAKTIF'
): Promise<void> {
  if (status === 'NONAKTIF') {
    const activeAttempts = await queryInsforgeRecords<{ id: string }>(
      `exam_attempts?select=id&id_siswa=eq.${encodeURIComponent(idSiswa)}&status=eq.IN_PROGRESS&limit=1`,
      accessToken
    );
    if (activeAttempts.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'ACTIVE_EXAM_IN_PROGRESS',
        userMessage: 'Siswa sedang mengerjakan ujian aktif (IN_PROGRESS).',
        recoveryHint: 'Selesaikan atau hentikan sesi ujian siswa melalui menu Pengawasan sebelum menonaktifkan akun.',
        isAuthExpired: false,
      });
    }
  }

  await mutateInsforgeRecords(
    `students?id_siswa=eq.${encodeURIComponent(idSiswa)}`,
    'PATCH',
    accessToken,
    { status }
  );
}

export async function resetAdminStudentCredential(
  accessToken: string,
  idSiswa: string,
  newPassword: string,
  markPinPrinted = true
): Promise<{ credential_state: string }> {
  if (!validatePasswordStrengthClient(newPassword)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi baru harus minimal 8 karakter dengan minimal 1 angka.',
      recoveryHint: 'Gunakan tombol acak aman atau tambahkan kombinasi angka.',
      isAuthExpired: false,
    });
  }

  const res = await callAuthResolveEdge<{ credential_state?: string }>(accessToken, {
    action: 'admin_reset_credential',
    role: 'SISWA',
    entity_id: idSiswa,
    new_password: newPassword,
    mark_pin_printed: markPinPrinted,
    unlock: true,
  });

  return { credential_state: res.credential_state || (markPinPrinted ? 'PIN_PRINTED' : 'PROVISIONED') };
}

export async function fetchAdminStudentParticipationSummary(
  accessToken: string,
  idSiswa: string
): Promise<{
  officialCount: number;
  practiceCount: number;
  attemptCount: number;
  sessionsSummary: string[];
}> {
  const [currentPeriod, epRowsRaw, praRows, attRows, sessionRowsRaw, roomRows] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    queryInsforgeRecords<{
      sesi_id: string;
      ruang_id: string;
      paket_id: string;
      mapel?: string;
      status: string;
      period_id?: string | null;
    }>(
      `exam_participants?select=sesi_id,ruang_id,paket_id,mapel,status,period_id&id_siswa=eq.${encodeURIComponent(idSiswa)}&archived_at=is.null`,
      accessToken
    ),
    queryInsforgeRecords<{ paket_id: string; status: string }>(
      `practice_package_assignments?select=paket_id,status&id_siswa=eq.${encodeURIComponent(idSiswa)}&archived_at=is.null`,
      accessToken
    ),
    queryInsforgeRecords<{ id: string }>(
      `exam_attempts?select=id&id_siswa=eq.${encodeURIComponent(idSiswa)}`,
      accessToken
    ),
    queryInsforgeRecords<{
      sesi_id: string;
      kode_sesi?: string | null;
      tanggal?: string | null;
      jam_mulai?: string | null;
      period_id?: string | null;
    }>(
      'exam_sessions?select=sesi_id,kode_sesi,tanggal,jam_mulai,period_id&archived_at=is.null',
      accessToken
    ).catch(() => []),
    queryInsforgeRecords<{
      ruang_id: string;
      nama_ruang: string;
      nama_ruang_fisik?: string | null;
    }>(
      'rooms?select=ruang_id,nama_ruang,nama_ruang_fisik&archived_at=is.null',
      accessToken
    ).catch(() => []),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const epRows = filterRowsByCurrentPeriod(epRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const sessionMap = new Map(sessionRowsRaw.map((s) => [s.sesi_id, s]));
  const roomMap = new Map(roomRows.map((r) => [r.ruang_id, r]));

  const sortedEpRows = [...epRows].sort((a, b) => {
    const sA = sessionMap.get(a.sesi_id);
    const sB = sessionMap.get(b.sesi_id);
    return (
      compareSessionsChronologically(
        { sesi_id: a.sesi_id, kode_sesi: sA?.kode_sesi, tanggal: sA?.tanggal, jam_mulai: sA?.jam_mulai },
        { sesi_id: b.sesi_id, kode_sesi: sB?.kode_sesi, tanggal: sB?.tanggal, jam_mulai: sB?.jam_mulai }
      ) || compareNaturalText(a.paket_id, b.paket_id)
    );
  });

  return {
    officialCount: sortedEpRows.length,
    practiceCount: praRows.length,
    attemptCount: attRows.length,
    sessionsSummary: sortedEpRows.map((e) => {
      const ses = sessionMap.get(e.sesi_id);
      const rm = roomMap.get(e.ruang_id);
      const timeTag = ses?.tanggal
        ? ` (${ses.tanggal}${ses.jam_mulai ? ` ${String(ses.jam_mulai).slice(0, 5)}` : ''})`
        : '';
      const roomTag = rm?.nama_ruang_fisik ? `${rm.nama_ruang_fisik} / ${e.ruang_id}` : e.ruang_id;
      return `${e.sesi_id}${timeTag} · ${roomTag} · ${e.paket_id} (${e.status})`;
    }),
  };
}

// ============================================================================
// 3. Proctors & Proctor Assignments Administration
// ============================================================================

interface RawProctorDbRow {
  id: string;
  auth_user_id: string | null;
  id_pengawas: string;
  nama: string;
  username: string;
  status: 'AKTIF' | 'NONAKTIF';
  credential_state: CredentialState;
  initial_pin_printed_at: string | null;
  is_teacher?: boolean;
  is_proctor?: boolean;
  assigned_mapel?: string[] | null;
  staff_nip?: string | null;
  identity_status?: 'VERIFIED' | 'NEEDS_REVIEW';
  created_at: string;
  updated_at: string;
}

export async function listAdminProctors(
  accessToken: string,
  params: {
    search?: string;
    status?: 'ALL' | 'AKTIF' | 'NONAKTIF';
    capability?: 'ALL' | 'GURU' | 'PENGAWAS' | 'DUAL';
  } = {}
): Promise<AdminProctorRecord[]> {
  const filters = [
    'select=id,auth_user_id,id_pengawas,nama,username,status,credential_state,initial_pin_printed_at,is_teacher,is_proctor,assigned_mapel,staff_nip,identity_status,created_at,updated_at',
    'order=nama.asc,id_pengawas.asc',
    'limit=200',
  ];
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  if (params.capability === 'GURU') {
    filters.push('is_teacher=eq.true');
  } else if (params.capability === 'PENGAWAS') {
    filters.push('is_proctor=eq.true');
  } else if (params.capability === 'DUAL') {
    filters.push('is_teacher=eq.true', 'is_proctor=eq.true');
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(
      `or=(nama.ilike.${q},id_pengawas.ilike.${q},username.ilike.${q},staff_nip.ilike.${q})`
    );
  }

  const rows = await queryInsforgeRecords<RawProctorDbRow>(`proctors?${filters.join('&')}`, accessToken);
  return rows.map((r) => ({
    id: r.id,
    id_pengawas: r.id_pengawas,
    nama: r.nama,
    username: r.username,
    status: r.status,
    credential_state: r.credential_state,
    initial_pin_printed_at: r.initial_pin_printed_at,
    has_linked_auth: Boolean(r.auth_user_id),
    is_teacher: Boolean(r.is_teacher),
    is_proctor: r.is_proctor !== false,
    assigned_mapel: Array.isArray(r.assigned_mapel) ? r.assigned_mapel : [],
    staff_nip: r.staff_nip ?? null,
    identity_status: r.identity_status === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'VERIFIED',
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export async function provisionAdminProctor(
  accessToken: string,
  input: {
    id_pengawas: string;
    nama: string;
    username: string;
    initial_password: string;
    mark_pin_printed?: boolean;
  }
): Promise<{ entity_id: string; username: string }> {
  const idPengawas = input.id_pengawas.trim();
  const nama = input.nama.trim();
  const username = input.username.trim();
  if (!idPengawas || !nama || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'ID Pengawas, Nama Lengkap, dan Username wajib diisi.',
      recoveryHint: 'Lengkapi identitas pengawas sebelum menyimpan.',
      isAuthExpired: false,
    });
  }
  if (!validatePasswordStrengthClient(input.initial_password)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi awal Pengawas harus minimal 8 karakter dengan angka.',
      recoveryHint: 'Gunakan tombol Buat PIN Otomatis.',
      isAuthExpired: false,
    });
  }

  const [dupId, dupUser] = await Promise.all([
    queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&id_pengawas=eq.${encodeURIComponent(idPengawas)}&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&username=ilike.${encodeURIComponent(username)}&limit=1`,
      accessToken
    ),
  ]);
  if (dupId.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_PROCTOR_ID',
      userMessage: `ID Pengawas "${idPengawas}" sudah terdaftar.`,
      recoveryHint: 'Gunakan ID Pengawas yang berbeda.',
      isAuthExpired: false,
    });
  }
  if (dupUser.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_USERNAME',
      userMessage: `Username pengawas "${username}" sudah digunakan.`,
      recoveryHint: 'Pilih username unik.',
      isAuthExpired: false,
    });
  }

  const res = await callAuthResolveEdge<{ linked_entity_id?: string; username?: string }>(
    accessToken,
    {
      action: 'admin_provision',
      role: 'PENGAWAS',
      entity_id: idPengawas,
      nama,
      username,
      initial_password: input.initial_password,
      must_change_password: true,
      mark_pin_printed: Boolean(input.mark_pin_printed),
    }
  );
  return {
    entity_id: res.linked_entity_id || idPengawas,
    username: res.username || username,
  };
}

export async function updateAdminProctorMetadata(
  accessToken: string,
  idPengawas: string,
  patch: {
    nama: string;
    username: string;
    staff_nip?: string | null;
    assigned_mapel?: string[];
  }
): Promise<void> {
  const nama = patch.nama.trim();
  const username = patch.username.trim();
  const staffNip = patch.staff_nip?.trim() || null;
  if (!nama || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Nama dan username staf wajib diisi.',
      recoveryHint: 'Lengkapi kolom yang kosong.',
      isAuthExpired: false,
    });
  }
  const dupUser = await queryInsforgeRecords<{ id_pengawas: string }>(
    `proctors?select=id_pengawas&username=ilike.${encodeURIComponent(username)}&id_pengawas=neq.${encodeURIComponent(idPengawas)}&limit=1`,
    accessToken
  );
  if (dupUser.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_USERNAME',
      userMessage: `Username "${username}" sudah digunakan guru/pengawas lain.`,
      recoveryHint: 'Pilih username unik.',
      isAuthExpired: false,
    });
  }
  if (staffNip) {
    const dupNip = await queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&staff_nip=ilike.${encodeURIComponent(staffNip)}&id_pengawas=neq.${encodeURIComponent(idPengawas)}&limit=1`,
      accessToken
    );
    if (dupNip.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'DUPLICATE_STAFF_NIP',
        userMessage: `NIP/Identitas "${staffNip}" sudah dipakai staf lain.`,
        recoveryHint: 'Periksa kembali NIP/NUPTK staf agar tidak ganda.',
        isAuthExpired: false,
      });
    }
  }
  const payload: Record<string, unknown> = {
    nama,
    username,
    ...(patch.staff_nip !== undefined ? { staff_nip: staffNip } : {}),
    ...(patch.assigned_mapel !== undefined
      ? {
          assigned_mapel: Array.from(
            new Set(patch.assigned_mapel.map((m) => m.trim().toUpperCase()).filter(Boolean))
          ),
        }
      : {}),
  };
  await mutateInsforgeRecords(
    `proctors?id_pengawas=eq.${encodeURIComponent(idPengawas)}`,
    'PATCH',
    accessToken,
    payload
  );
}

export async function provisionAdminStaffAccount(
  accessToken: string,
  input: {
    id_pengawas: string;
    nama: string;
    username: string;
    initial_password: string;
    is_teacher: boolean;
    is_proctor: boolean;
    assigned_mapel: string[];
    staff_nip?: string | null;
    mark_pin_printed?: boolean;
  }
): Promise<{ entity_id: string; username: string; role: 'GURU' | 'PENGAWAS' }> {
  const idPengawas = input.id_pengawas.trim();
  const nama = input.nama.trim();
  const username = input.username.trim();
  const staffNip = input.staff_nip?.trim() || null;
  const cleanMapel = Array.from(
    new Set(input.assigned_mapel.map((m) => m.trim().toUpperCase()).filter(Boolean))
  );

  if (!idPengawas || !nama || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'ID Staf, Nama Lengkap, dan Username wajib diisi.',
      recoveryHint: 'Lengkapi identitas guru/pengawas sebelum menyimpan.',
      isAuthExpired: false,
    });
  }
  if (!input.is_teacher && !input.is_proctor) {
    throw new InsforgeApiError({
      status: 400,
      code: 'CAPABILITY_REQUIRED',
      userMessage: 'Minimal satu peran (Guru atau Pengawas) harus dipilih.',
      recoveryHint: 'Centang peran Guru, Pengawas, atau keduanya.',
      isAuthExpired: false,
    });
  }
  if (!validatePasswordStrengthClient(input.initial_password)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi awal Guru/Pengawas harus minimal 8 karakter dengan angka.',
      recoveryHint: 'Gunakan tombol Buat Sandi Acak.',
      isAuthExpired: false,
    });
  }

  const [dupId, dupUser, dupStudent] = await Promise.all([
    queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&id_pengawas=eq.${encodeURIComponent(idPengawas)}&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&username=ilike.${encodeURIComponent(username)}&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&or=(id_siswa.ilike.${encodeURIComponent(idPengawas)},username.ilike.${encodeURIComponent(username)})&limit=1`,
      accessToken
    ),
  ]);
  if (dupId.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_PROCTOR_ID',
      userMessage: `ID Staf "${idPengawas}" sudah terdaftar.`,
      recoveryHint: 'Gunakan ID Staf yang berbeda atau kelola akun yang sudah ada.',
      isAuthExpired: false,
    });
  }
  if (dupUser.length > 0 || dupStudent.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_USERNAME',
      userMessage: `Username "${username}" sudah digunakan akun lain.`,
      recoveryHint: 'Pilih username unik.',
      isAuthExpired: false,
    });
  }
  if (staffNip) {
    const dupNip = await queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&staff_nip=ilike.${encodeURIComponent(staffNip)}&limit=1`,
      accessToken
    );
    if (dupNip.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'DUPLICATE_STAFF_NIP',
        userMessage: `NIP/Identitas "${staffNip}" sudah dipakai staf lain.`,
        recoveryHint: 'Periksa kembali NIP staf agar tidak ganda.',
        isAuthExpired: false,
      });
    }
  }

  const primaryRole: 'GURU' | 'PENGAWAS' = input.is_teacher ? 'GURU' : 'PENGAWAS';
  const res = await callAuthResolveEdge<{ linked_entity_id?: string; username?: string }>(
    accessToken,
    {
      action: 'admin_provision',
      role: primaryRole,
      entity_id: idPengawas,
      nama,
      username,
      is_teacher: input.is_teacher,
      is_proctor: input.is_proctor,
      assigned_mapel: cleanMapel,
      ...(staffNip ? { staff_nip: staffNip } : {}),
      initial_password: input.initial_password,
      must_change_password: true,
      mark_pin_printed: Boolean(input.mark_pin_printed),
    }
  );
  return {
    entity_id: res.linked_entity_id || idPengawas,
    username: res.username || username,
    role: primaryRole,
  };
}

export async function updateAdminStaffCapabilities(
  accessToken: string,
  input: {
    id_pengawas: string;
    is_teacher: boolean;
    is_proctor: boolean;
    assigned_mapel?: string[];
    staff_nip?: string | null;
  }
): Promise<{
  updated: boolean;
  id_pengawas: string;
  is_teacher: boolean;
  is_proctor: boolean;
  assigned_mapel: string[];
  active_role: string;
}> {
  const cleanMapel =
    input.assigned_mapel !== undefined
      ? Array.from(new Set(input.assigned_mapel.map((m) => m.trim().toUpperCase()).filter(Boolean)))
      : null;

  return callInsforgeRpc('rpc_admin_set_staff_capabilities', accessToken, {
    p_id_pengawas: input.id_pengawas.trim(),
    p_is_teacher: input.is_teacher,
    p_is_proctor: input.is_proctor,
    p_assigned_mapel: cleanMapel,
    p_staff_nip: input.staff_nip !== undefined ? input.staff_nip?.trim() || '' : null,
  });
}

export async function setAdminProctorStatus(
  accessToken: string,
  idPengawas: string,
  status: 'AKTIF' | 'NONAKTIF'
): Promise<void> {
  await mutateInsforgeRecords(
    `proctors?id_pengawas=eq.${encodeURIComponent(idPengawas)}`,
    'PATCH',
    accessToken,
    { status }
  );
}

export async function bulkUpdateAdminStaff(
  accessToken: string,
  input: {
    idPengawases: string[];
    status?: 'AKTIF' | 'NONAKTIF';
    is_teacher?: boolean;
    is_proctor?: boolean;
    assigned_mapel?: string[];
  }
): Promise<{ updatedCount: number }> {
  const uniqueIds = Array.from(new Set(input.idPengawases.map((s) => s.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { updatedCount: 0 };

  if (input.status) {
    for (let i = 0; i < uniqueIds.length; i += 50) {
      const chunk = uniqueIds.slice(i, i + 50);
      const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
      await mutateInsforgeRecords(
        `proctors?id_pengawas=in.(${encodeURIComponent(inExpr)})`,
        'PATCH',
        accessToken,
        { status: input.status }
      );
    }
  }

  if (
    input.is_teacher !== undefined &&
    input.is_proctor !== undefined
  ) {
    for (const id of uniqueIds) {
      await updateAdminStaffCapabilities(accessToken, {
        id_pengawas: id,
        is_teacher: input.is_teacher,
        is_proctor: input.is_proctor,
        assigned_mapel: input.assigned_mapel,
      });
    }
  }

  return { updatedCount: uniqueIds.length };
}

export async function resetAdminProctorCredential(
  accessToken: string,
  idPengawas: string,
  newPassword: string,
  markPinPrinted = true,
  staffRole: 'GURU' | 'PENGAWAS' = 'PENGAWAS'
): Promise<{ credential_state: string }> {
  if (!validatePasswordStrengthClient(newPassword)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi baru minimal 8 karakter dengan minimal 1 angka.',
      recoveryHint: 'Gunakan tombol acak aman.',
      isAuthExpired: false,
    });
  }
  const res = await callAuthResolveEdge<{ credential_state?: string }>(accessToken, {
    action: 'admin_reset_credential',
    role: staffRole,
    entity_id: idPengawas,
    new_password: newPassword,
    mark_pin_printed: markPinPrinted,
    unlock: true,
  });
  return { credential_state: res.credential_state || (markPinPrinted ? 'PIN_PRINTED' : 'PROVISIONED') };
}

// ============================================================================
// 3B. Administrator Accounts Governance
// ============================================================================

export interface AdminAccountRecord {
  user_id: string;
  role: 'ADMIN';
  linked_entity_id: string | null;
  active: boolean;
  must_change_password: boolean;
  created_at: string;
  updated_at: string;
}

export async function listAdminAccounts(accessToken: string): Promise<AdminAccountRecord[]> {
  return queryInsforgeRecords<AdminAccountRecord>(
    'user_roles?role=eq.ADMIN&select=user_id,role,linked_entity_id,active,must_change_password,created_at,updated_at&order=created_at.asc',
    accessToken
  );
}

export async function provisionAdminAccount(
  accessToken: string,
  input: {
    entity_id: string;
    nama: string;
    username: string;
    email?: string;
    initial_password: string;
    must_change_password?: boolean;
  }
): Promise<{ entity_id: string; username: string; must_change_password: boolean }> {
  const entityId = input.entity_id.trim();
  const nama = input.nama.trim();
  const username = input.username.trim();
  const email = input.email?.trim().toLowerCase() ?? '';

  if (!entityId || !nama || !username) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'ID Administrator, Nama Lengkap, dan Username wajib diisi.',
      recoveryHint: 'Lengkapi seluruh kolom identitas administrator sebelum menyimpan.',
      isAuthExpired: false,
    });
  }
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new InsforgeApiError({
      status: 400,
      code: 'INVALID_EMAIL',
      userMessage: 'Format alamat email administrator tidak valid.',
      recoveryHint: 'Gunakan email resmi yang valid atau kosongkan agar memakai domain internal sekolah.',
      isAuthExpired: false,
    });
  }
  if (!validatePasswordStrengthClient(input.initial_password)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi awal Administrator harus minimal 8 karakter dan mengandung minimal 1 angka.',
      recoveryHint: 'Gunakan tombol Buat PIN Otomatis atau ketik sandi minimal 8 karakter dengan angka.',
      isAuthExpired: false,
    });
  }

  const existingAdmins = await listAdminAccounts(accessToken);
  const dupEntity = existingAdmins.some(
    (a) => (a.linked_entity_id ?? '').trim().toLowerCase() === entityId.toLowerCase()
  );
  if (dupEntity) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_ADMIN_ID',
      userMessage: `ID Administrator "${entityId}" sudah terdaftar.`,
      recoveryHint: 'Gunakan ID Administrator baru yang belum dipakai atau gunakan fitur Reset Sandi untuk akun yang sudah ada.',
      isAuthExpired: false,
    });
  }

  const [dupStudent, dupProctor] = await Promise.all([
    queryInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&or=(id_siswa.ilike.${encodeURIComponent(entityId)},username.ilike.${encodeURIComponent(username)})&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_pengawas: string }>(
      `proctors?select=id_pengawas&or=(id_pengawas.ilike.${encodeURIComponent(entityId)},username.ilike.${encodeURIComponent(username)})&limit=1`,
      accessToken
    ),
  ]);
  if (dupStudent.length > 0 || dupProctor.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'ROLE_IDENTIFIER_CONFLICT',
      userMessage: `ID atau username "${entityId}" / "${username}" sudah terpakai pada akun Siswa atau Pengawas.`,
      recoveryHint: 'Gunakan kode identitas khusus Administrator (misalnya ADM-MLATI-01) untuk mencegah bentrok peran.',
      isAuthExpired: false,
    });
  }

  const mustChangePassword = input.must_change_password ?? true;
  const res = await callAuthResolveEdge<{
    linked_entity_id?: string;
    username?: string;
    must_change_password?: boolean;
  }>(accessToken, {
    action: 'admin_provision',
    role: 'ADMIN',
    entity_id: entityId,
    nama,
    username,
    ...(email ? { email } : {}),
    initial_password: input.initial_password,
    must_change_password: mustChangePassword,
    mark_pin_printed: false,
  });

  return {
    entity_id: res.linked_entity_id || entityId,
    username: res.username || username,
    must_change_password: res.must_change_password ?? mustChangePassword,
  };
}

export async function resetAdminAccountCredential(
  accessToken: string,
  input: {
    entity_id: string;
    new_password: string;
  }
): Promise<{ credential_state: string }> {
  const entityId = input.entity_id.trim();
  if (!entityId) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'ID Administrator wajib diisi untuk reset kata sandi.',
      recoveryHint: 'Pilih akun Administrator yang valid dari daftar.',
      isAuthExpired: false,
    });
  }
  if (!validatePasswordStrengthClient(input.new_password)) {
    throw new InsforgeApiError({
      status: 400,
      code: 'WEAK_PASSWORD',
      userMessage: 'Kata sandi baru minimal 8 karakter dengan minimal 1 angka.',
      recoveryHint: 'Gunakan tombol Acak Baru atau kombinasikan huruf dan angka.',
      isAuthExpired: false,
    });
  }

  const res = await callAuthResolveEdge<{ credential_state?: string }>(accessToken, {
    action: 'admin_reset_credential',
    role: 'ADMIN',
    entity_id: entityId,
    new_password: input.new_password,
    mark_pin_printed: false,
    unlock: true,
  });

  return { credential_state: res.credential_state || 'PROVISIONED' };
}

export async function setAdminAccountStatus(
  accessToken: string,
  targetUserId: string,
  active: boolean
): Promise<{ updated: boolean; user_id: string; linked_entity_id: string | null; active: boolean }> {
  return callInsforgeRpc('rpc_admin_set_admin_account_status', accessToken, {
    p_target_user_id: targetUserId,
    p_active: active,
  });
}

export interface AdminActiveSessionItem {
  session_id: string;
  user_id: string;
  role: string;
  app_role?: string | null;
  linked_entity_id?: string | null;
  device_id?: string | null;
  client_type?: string | null;
  ip_address?: string | null;
  created_at?: string;
  last_seen_at?: string;
  expires_at?: string;
}

export async function listAdminActiveSessions(
  accessToken: string,
  targetUserId?: string
): Promise<AdminActiveSessionItem[]> {
  const qs = targetUserId ? `?user_id=${encodeURIComponent(targetUserId)}` : '';
  try {
    const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/sessions/active${qs}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
    });
    if (!res.ok) return [];
    const data = (await res.json().catch(() => ({}))) as { sessions?: AdminActiveSessionItem[] };
    return Array.isArray(data.sessions) ? data.sessions : [];
  } catch {
    return [];
  }
}

export async function transferAdminExamExecution(
  accessToken: string,
  request: {
    attempt_id: string;
    target_session_id: string;
    expected_owner_session_id: string | null;
    expected_generation: number;
    reason: string;
    confirm_action: true;
    reauth_password?: string;
  },
  idempotencyKey: string,
): Promise<{ attempt_id: string; owner_session_id: string; generation: number }> {
  const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/sessions/exam-transfer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`, 'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(request),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throwApiErrorFromResponse(res, data, null);
  if (data.attempt_id !== request.attempt_id || data.owner_session_id !== request.target_session_id ||
      data.generation !== request.expected_generation + 1) {
    throw new Error('Status pemindahan belum terverifikasi. Periksa kembali pemilik di panel ini.');
  }
  return data;
}

export async function revokeAdminUserSession(
  accessToken: string,
  args: {
    targetUserId: string;
    targetSessionId?: string;
    revokeAll?: boolean;
    reason?: string;
    reauthPassword?: string;
  }
): Promise<{ revoked: boolean; revokedSessionId?: string | null; revokedCount: number; authVersion: number }> {
  const res = await fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/auth/sessions/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      target_user_id: args.targetUserId,
      ...(args.targetSessionId ? { target_session_id: args.targetSessionId } : {}),
      ...(args.revokeAll ? { revoke_all: true } : {}),
      reason: args.reason || 'Pencabutan sesi aktif oleh Administrator',
      confirm_action: true,
      ...(args.reauthPassword ? { reauth_password: args.reauthPassword } : {}),
      idempotency_key: `revoke-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throwApiErrorFromResponse(res, body, null);
  }
  return {
    revoked: Boolean(body.revoked ?? true),
    revokedSessionId: typeof body.revokedSessionId === 'string' ? body.revokedSessionId : null,
    revokedCount: Number(body.revokedCount ?? 1),
    authVersion: Number(body.authVersion ?? 0),
  };
}

export interface StaffReconciliationQueueItem {
  id: string;
  source_batch: string;
  source_id_pengawas: string;
  source_nama: string;
  source_username: string;
  matched_proctor_id: string | null;
  conflict_reason: string;
  status: 'PENDING' | 'RESOLVED_LINKED' | 'RESOLVED_NEW' | 'IGNORED';
  notes: string;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function listStaffReconciliationQueue(
  accessToken: string,
  status: 'ALL' | 'PENDING' | 'RESOLVED_LINKED' | 'RESOLVED_NEW' | 'IGNORED' = 'PENDING'
): Promise<StaffReconciliationQueueItem[]> {
  const filters = ['select=id,source_batch,source_id_pengawas,source_nama,source_username,matched_proctor_id,conflict_reason,status,notes,created_at,updated_at', 'order=created_at.desc,id.asc', 'limit=100'];
  if (status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(status)}`);
  }
  return queryInsforgeRecords<StaffReconciliationQueueItem>(
    `staff_identity_reconciliation_queue?${filters.join('&')}`,
    accessToken
  );
}

export async function resolveStaffReconciliationItem(
  accessToken: string,
  id: string,
  patch: {
    status: 'RESOLVED_LINKED' | 'RESOLVED_NEW' | 'IGNORED';
    matched_proctor_id?: string | null;
    notes?: string;
  }
): Promise<void> {
  await mutateInsforgeRecords(
    `staff_identity_reconciliation_queue?id=eq.${encodeURIComponent(id)}`,
    'PATCH',
    accessToken,
    {
      status: patch.status,
      ...(patch.matched_proctor_id !== undefined
        ? { matched_proctor_id: patch.matched_proctor_id }
        : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
      resolved_at: new Date().toISOString(),
    }
  );
}

export interface AdminActivityLogRecord {
  id: string;
  sesi_id: string | null;
  paket_id: string | null;
  id_siswa: string | null;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string | null;
  aktivitas: string;
  keterangan: string;
  actor_user_id: string | null;
  created_at: string;
}

export interface AdminViolationLogRecord {
  id: string;
  id_pelanggaran: string;
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  nama: string;
  kelas: string;
  mapel: string;
  ruang_id: string | null;
  jenis: string;
  tingkat: string;
  keterangan: string;
  tindakan: string;
  actor_role: string;
  created_at: string;
}

export async function listAdminOperationalAuditLogs(
  accessToken: string,
  params: { search?: string; limit?: number } = {}
): Promise<{
  activities: AdminActivityLogRecord[];
  violations: AdminViolationLogRecord[];
}> {
  const limit = Math.min(Math.max(params.limit ?? 80, 10), 200);
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  const actFilters = [
    'select=id,sesi_id,paket_id,id_siswa,nama,kelas,mapel,ruang_id,aktivitas,keterangan,actor_user_id,created_at,period_id',
    'order=created_at.desc',
    `limit=${limit}`,
  ];
  const vioFilters = [
    'select=id,id_pelanggaran,sesi_id,paket_id,id_siswa,nama,kelas,mapel,ruang_id,jenis,tingkat,keterangan,tindakan,actor_role,created_at,period_id',
    'order=created_at.desc',
    `limit=${limit}`,
  ];
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    actFilters.push(`or=(nama.ilike.${q},aktivitas.ilike.${q},keterangan.ilike.${q})`);
    vioFilters.push(`or=(nama.ilike.${q},jenis.ilike.${q},keterangan.ilike.${q})`);
  }

  const [currentPeriod, activitiesRaw, violationsRaw] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    queryInsforgeRecords<AdminActivityLogRecord & { period_id?: string | null }>(
      `activity_logs?${actFilters.join('&')}`,
      accessToken
    ),
    queryInsforgeRecords<AdminViolationLogRecord & { period_id?: string | null }>(
      `violation_logs?${vioFilters.join('&')}`,
      accessToken
    ),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  return {
    activities: filterRowsByCurrentPeriod(activitiesRaw, activePeriodId, 'ACTIVE_ONLY'),
    violations: filterRowsByCurrentPeriod(violationsRaw, activePeriodId, 'ACTIVE_ONLY'),
  };
}

export async function listAdminProctorAssignments(accessToken: string): Promise<{
  official: AdminOfficialProctorAssignmentRecord[];
  practice: AdminPracticeProctorAssignmentRecord[];
}> {
  const [currentPeriod, offRowsRaw, praRows, proctorRows, sessionRowsRaw, roomRows, packageRowsRaw] =
    await Promise.all([
      fetchCurrentExamPeriod(accessToken),
      fetchAllInsforgeRecords<{
        id: string;
        id_penugasan: string;
        sesi_id: string;
        id_pengawas: string;
        ruang_id: string;
        period_id?: string | null;
        status: 'AKTIF' | 'NONAKTIF';
      }>(
        'proctor_session_assignments?select=id,id_penugasan,sesi_id,id_pengawas,ruang_id,period_id,status&archived_at=is.null&order=sesi_id.asc,ruang_id.asc',
        accessToken
      ),
      fetchAllInsforgeRecords<{
        id: string;
        id_penugasan: string;
        id_pengawas: string;
        paket_id: string;
        kelas: string;
        status: 'AKTIF' | 'NONAKTIF';
      }>(
        'practice_proctor_assignments?select=id,id_penugasan,id_pengawas,paket_id,kelas,status&archived_at=is.null&order=paket_id.asc,kelas.asc',
        accessToken
      ),
      fetchAllInsforgeRecords<{ id_pengawas: string; nama: string }>(
        'proctors?select=id_pengawas,nama',
        accessToken
      ),
      fetchAllInsforgeRecords<{
        sesi_id: string;
        kode_sesi?: string | null;
        nama_sesi: string;
        tanggal?: string | null;
        jam_mulai?: string | null;
        period_id?: string | null;
      }>(
        'exam_sessions?select=sesi_id,kode_sesi,nama_sesi,tanggal,jam_mulai,period_id&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{
        ruang_id: string;
        nama_ruang: string;
        physical_room_id?: string | null;
        nama_ruang_fisik?: string | null;
        group_slot?: 'A' | 'B' | null;
        period_id?: string | null;
      }>(
        'rooms?select=ruang_id,nama_ruang,physical_room_id,nama_ruang_fisik,group_slot,period_id&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{ paket_id: string; nama_paket: string; period_id?: string | null }>(
        'question_packages?select=paket_id,nama_paket,period_id&archived_at=is.null',
        accessToken
      ),
    ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const offRows = filterRowsByCurrentPeriod(offRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const sessionRows = filterRowsByCurrentPeriod(sessionRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const packageRows = filterRowsByCurrentPeriod(packageRowsRaw, activePeriodId, 'ACTIVE_ONLY');

  const procMap = new Map(proctorRows.map((p) => [p.id_pengawas, p.nama]));
  const sessObjMap = new Map(sessionRows.map((s) => [s.sesi_id, s]));
  const roomMap = new Map(roomRows.map((r) => [r.ruang_id, r]));
  const pkgMap = new Map(packageRows.map((pk) => [pk.paket_id, pk.nama_paket]));

  const official = offRows
    .map((o) => {
      const rm = roomMap.get(o.ruang_id);
      const ses = sessObjMap.get(o.sesi_id);
      return {
        ...o,
        proctor_nama: procMap.get(o.id_pengawas) || o.id_pengawas,
        session_nama: ses?.nama_sesi || o.sesi_id,
        room_nama: rm?.nama_ruang || o.ruang_id,
        physical_room_id: rm?.physical_room_id ?? null,
        room_fisik_nama: rm?.nama_ruang_fisik ?? null,
      };
    })
    .sort((a, b) => {
      const sA = sessObjMap.get(a.sesi_id);
      const sB = sessObjMap.get(b.sesi_id);
      const rA = roomMap.get(a.ruang_id);
      const rB = roomMap.get(b.ruang_id);
      return (
        compareSessionsChronologically(
          { sesi_id: a.sesi_id, kode_sesi: sA?.kode_sesi, tanggal: sA?.tanggal, jam_mulai: sA?.jam_mulai },
          { sesi_id: b.sesi_id, kode_sesi: sB?.kode_sesi, tanggal: sB?.tanggal, jam_mulai: sB?.jam_mulai }
        ) ||
        compareGroupRoomsNumerically(
          {
            ruang_id: a.ruang_id,
            nama_ruang: a.room_nama,
            physical_room_id: a.physical_room_id,
            nama_ruang_fisik: a.room_fisik_nama,
            group_slot: rA?.group_slot,
          },
          {
            ruang_id: b.ruang_id,
            nama_ruang: b.room_nama,
            physical_room_id: b.physical_room_id,
            nama_ruang_fisik: b.room_fisik_nama,
            group_slot: rB?.group_slot,
          }
        ) ||
        compareNaturalText(a.proctor_nama, b.proctor_nama)
      );
    });

  return {
    official,
    practice: praRows.map((p) => ({
      ...p,
      proctor_nama: procMap.get(p.id_pengawas) || p.id_pengawas,
      package_name: pkgMap.get(p.paket_id) || p.paket_id,
    })),
  };
}

export async function bulkToggleOfficialProctorAssignmentsStatus(
  accessToken: string,
  idPenugasans: string[],
  status: 'AKTIF' | 'NONAKTIF'
): Promise<{ updatedCount: number }> {
  const ids = Array.from(new Set(idPenugasans.map((id) => id.trim()).filter(Boolean)));
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `proctor_session_assignments?id_penugasan=in.(${encodeURIComponent(inExpr)})`,
      'PATCH',
      accessToken,
      { status }
    );
  }
  return { updatedCount: ids.length };
}

export async function bulkDeleteOfficialProctorAssignments(
  accessToken: string,
  idPenugasans: string[]
): Promise<{ deletedCount: number }> {
  const ids = Array.from(new Set(idPenugasans.map((id) => id.trim()).filter(Boolean)));
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `proctor_session_assignments?id_penugasan=in.(${encodeURIComponent(inExpr)})`,
      'DELETE',
      accessToken
    );
  }
  return { deletedCount: ids.length };
}

export async function createOfficialProctorAssignment(
  accessToken: string,
  input: { sesi_id: string; id_pengawas: string; ruang_id: string; period_id?: string }
): Promise<void> {
  const existing = await queryInsforgeRecords<{ id_penugasan: string; ruang_id: string; status: string }>(
    `proctor_session_assignments?select=id_penugasan,ruang_id,status&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&id_pengawas=eq.${encodeURIComponent(input.id_pengawas)}&archived_at=is.null`,
    accessToken
  );

  const exactMatch = existing.find((e) => e.ruang_id === input.ruang_id);
  if (exactMatch) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_ASSIGNMENT',
      userMessage: 'Pengawas ini sudah terdaftar pada sesi dan ruang tersebut.',
      recoveryHint: 'Gunakan tombol status pada tabel penugasan bila ingin mengaktifkannya kembali.',
      isAuthExpired: false,
    });
  }

  const conflictingRoom = existing.find((e) => e.ruang_id !== input.ruang_id && e.status === 'AKTIF');
  if (conflictingRoom) {
    throw new InsforgeApiError({
      status: 409,
      code: 'PROCTOR_SESSION_CONFLICT',
      userMessage: `Pengawas sudah bertugas aktif di ruang "${conflictingRoom.ruang_id}" pada sesi "${input.sesi_id}".`,
      recoveryHint: 'Satu pengawas hanya boleh ditugaskan pada satu ruang aktif per sesi agar kode token tetap terkendali.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords('proctor_session_assignments', 'POST', accessToken, [
    {
      id_penugasan: makeScopedId('TGS', `${input.sesi_id}_${input.ruang_id}`),
      sesi_id: input.sesi_id,
      id_pengawas: input.id_pengawas,
      ruang_id: input.ruang_id,
      status: 'AKTIF',
      ...(input.period_id === undefined ? {} : { period_id: input.period_id }),
    },
  ]);
}

export async function toggleOfficialProctorAssignmentStatus(
  accessToken: string,
  idPenugasan: string,
  status: 'AKTIF' | 'NONAKTIF'
): Promise<void> {
  await mutateInsforgeRecords(
    `proctor_session_assignments?id_penugasan=eq.${encodeURIComponent(idPenugasan)}`,
    'PATCH',
    accessToken,
    { status }
  );
}

export async function deleteOfficialProctorAssignment(
  accessToken: string,
  idPenugasan: string
): Promise<void> {
  await mutateInsforgeRecords(
    `proctor_session_assignments?id_penugasan=eq.${encodeURIComponent(idPenugasan)}`,
    'DELETE',
    accessToken
  );
}

export async function createPracticeProctorAssignment(
  accessToken: string,
  input: { id_pengawas: string; paket_id: string; kelas: string }
): Promise<void> {
  const kelas = input.kelas.trim() || 'SEMUA';
  const existing = await queryInsforgeRecords<{ id_penugasan: string }>(
    `practice_proctor_assignments?select=id_penugasan&id_pengawas=eq.${encodeURIComponent(input.id_pengawas)}&paket_id=eq.${encodeURIComponent(input.paket_id)}&kelas=eq.${encodeURIComponent(kelas)}&archived_at=is.null&limit=1`,
    accessToken
  );
  if (existing.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_PRACTICE_PROCTOR',
      userMessage: 'Penugasan latihan untuk pengawas, paket, dan kelas ini sudah ada.',
      recoveryHint: 'Aktifkan atau kelola baris penugasan yang sudah ada.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords('practice_proctor_assignments', 'POST', accessToken, [
    {
      id_penugasan: makeScopedId('PGL', `${input.paket_id}_${kelas}`),
      id_pengawas: input.id_pengawas,
      paket_id: input.paket_id,
      kelas,
      status: 'AKTIF',
    },
  ]);
}

export async function togglePracticeProctorAssignmentStatus(
  accessToken: string,
  idPenugasan: string,
  status: 'AKTIF' | 'NONAKTIF'
): Promise<void> {
  await mutateInsforgeRecords(
    `practice_proctor_assignments?id_penugasan=eq.${encodeURIComponent(idPenugasan)}`,
    'PATCH',
    accessToken,
    { status }
  );
}

export async function deletePracticeProctorAssignment(
  accessToken: string,
  idPenugasan: string
): Promise<void> {
  await mutateInsforgeRecords(
    `practice_proctor_assignments?id_penugasan=eq.${encodeURIComponent(idPenugasan)}`,
    'DELETE',
    accessToken
  );
}

// ============================================================================
// 4. Rooms Administration
// ============================================================================

export async function listAdminPhysicalRooms(
  accessToken: string,
  params: { status?: 'ALL' | 'AKTIF' | 'NONAKTIF'; periodId?: string } = {}
): Promise<AdminPhysicalRoomRecord[]> {
  const filters = [
    'select=physical_room_id,period_id,room_number,kode_ruang_fisik,nama_ruang_fisik,kapasitas_fisik,kapasitas_status,group_a_ruang_id,group_b_ruang_id,status,notes',
    'archived_at=is.null',
    'order=room_number.asc,physical_room_id.asc',
  ];
  if (params.periodId !== undefined) filters.push(`period_id=eq.${encodeURIComponent(params.periodId)}`);
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  try {
    const [currentPeriod, rows] = await Promise.all([
      params.periodId === undefined ? fetchCurrentExamPeriod(accessToken) : Promise.resolve(null),
      queryInsforgeRecords<AdminPhysicalRoomRecord>(`physical_rooms?${filters.join('&')}`, accessToken),
    ]);
    return (params.periodId === undefined
      ? filterRowsByCurrentPeriod(rows, currentPeriod?.period_id ?? null, 'ACTIVE_ONLY')
      : rows.filter((r) => r.period_id === params.periodId))
      .filter(
        (r) =>
          Boolean(r) &&
          typeof r.physical_room_id === 'string' &&
          r.physical_room_id.trim() !== '' &&
          typeof r.kapasitas_fisik === 'number'
      )
      .sort(comparePhysicalRoomsNumerically);
  } catch (error) {
    if (params.periodId !== undefined) throw error;
    return [];
  }
}

export async function updateAdminPhysicalRoom(
  accessToken: string,
  input: {
    physical_room_id: string;
    nama_ruang_fisik?: string;
    kapasitas_fisik?: number;
    kapasitas_status?: 'PROVISIONAL_FROM_GROUPS' | 'ADMIN_VERIFIED';
    status?: 'AKTIF' | 'NONAKTIF';
    notes?: string | null;
    expected_updated_at?: string | null;
  }
): Promise<AdminPhysicalRoomRecord> {
  return callInsforgeRpc<AdminPhysicalRoomRecord>('rpc_admin_update_physical_room', accessToken, {
    p_physical_room_id: input.physical_room_id,
    p_nama_ruang_fisik: input.nama_ruang_fisik ?? null,
    p_kapasitas_fisik:
      input.kapasitas_fisik !== undefined ? Math.floor(Number(input.kapasitas_fisik)) : null,
    p_kapasitas_status: input.kapasitas_status ?? null,
    p_status: input.status ?? null,
    p_notes: input.notes ?? null,
    p_expected_updated_at: input.expected_updated_at ?? null,
  });
}

export async function createAdminPhysicalRoom(
  accessToken: string,
  input: {
    physical_room_id: string;
    kode_ruang_fisik: string;
    nama_ruang_fisik: string;
    room_number?: number;
    kapasitas_fisik: number;
    group_count?: number;
    notes?: string | null;
    period_id?: string | null;
  }
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_create_physical_room', accessToken, {
    p_physical_room_id: input.physical_room_id.trim(),
    p_kode_ruang_fisik: input.kode_ruang_fisik.trim(),
    p_nama_ruang_fisik: input.nama_ruang_fisik.trim(),
    p_room_number: input.room_number !== undefined ? Math.floor(input.room_number) : null,
    p_kapasitas_fisik: Math.floor(input.kapasitas_fisik),
    p_group_count: Math.min(6, Math.max(1, Math.floor(input.group_count ?? 2))),
    p_notes: input.notes ?? null,
    p_period_id: input.period_id ?? null,
  });
}

export async function setAdminPhysicalRoomStatus(
  accessToken: string,
  physicalRoomId: string,
  status: 'AKTIF' | 'NONAKTIF',
  expectedUpdatedAt?: string | null
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_set_physical_room_status', accessToken, {
    p_physical_room_id: physicalRoomId,
    p_status: status,
    p_expected_updated_at: expectedUpdatedAt ?? null,
  });
}

export async function createAdminPlacementGroup(
  accessToken: string,
  input: {
    physical_room_id: string;
    ruang_id: string;
    nama_ruang: string;
    group_slot?: string | null;
    kapasitas?: number;
    period_id?: string | null;
  }
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_create_placement_group', accessToken, {
    p_physical_room_id: input.physical_room_id.trim(),
    p_ruang_id: input.ruang_id.trim(),
    p_nama_ruang: input.nama_ruang.trim(),
    p_group_slot: input.group_slot ?? null,
    p_kapasitas: input.kapasitas !== undefined ? Math.floor(input.kapasitas) : null,
    p_period_id: input.period_id ?? null,
  });
}

export async function createAdminExamPeriod(
  accessToken: string,
  input: {
    period_id: string;
    nama_periode: string;
    academic_year: string;
    semester: string;
    exam_type: string;
    start_date: string;
    end_date: string;
    notes?: string | null;
    set_current?: boolean;
  }
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_create_exam_period', accessToken, {
    p_period_id: input.period_id.trim(),
    p_nama_periode: input.nama_periode.trim(),
    p_academic_year: input.academic_year.trim(),
    p_semester: input.semester.trim(),
    p_exam_type: input.exam_type.trim(),
    p_start_date: input.start_date,
    p_end_date: input.end_date,
    p_notes: input.notes ?? null,
    p_set_current: Boolean(input.set_current),
  });
}

export async function updateAdminExamPeriod(
  accessToken: string,
  input: {
    period_id: string;
    nama_periode?: string | null;
    academic_year?: string | null;
    semester?: string | null;
    exam_type?: string | null;
    start_date?: string | null;
    end_date?: string | null;
    status?: 'DRAFT' | 'AKTIF' | 'ARSIP' | null;
    notes?: string | null;
    set_current?: boolean;
    expected_updated_at?: string | null;
  }
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_update_exam_period', accessToken, {
    p_period_id: input.period_id,
    p_nama_periode: input.nama_periode ?? null,
    p_academic_year: input.academic_year ?? null,
    p_semester: input.semester ?? null,
    p_exam_type: input.exam_type ?? null,
    p_start_date: input.start_date ?? null,
    p_end_date: input.end_date ?? null,
    p_status: input.status ?? null,
    p_notes: input.notes ?? null,
    p_set_current: Boolean(input.set_current),
    p_expected_updated_at: input.expected_updated_at ?? null,
  });
}

export async function rotateAdminSessionToken(
  accessToken: string,
  sesiId: string,
  newToken?: string | null,
  expectedUpdatedAt?: string | null
): Promise<{ sesi_id: string; token: string; updated?: boolean }> {
  return callInsforgeRpc('rpc_admin_rotate_session_token', accessToken, {
    p_sesi_id: sesiId,
    p_new_token: newToken ? newToken.trim().toUpperCase() : null,
    p_expected_updated_at: expectedUpdatedAt ?? null,
  });
}

export async function setAdminSessionStatus(
  accessToken: string,
  sesiId: string,
  status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI',
  expectedUpdatedAt?: string | null
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_set_session_status', accessToken, {
    p_sesi_id: sesiId,
    p_status: status,
    p_expected_updated_at: expectedUpdatedAt ?? null,
  });
}

export async function assignAdminPhysicalRoomProctor(
  accessToken: string,
  input: {
    sesi_id: string;
    physical_room_id: string;
    id_pengawas: string;
    action: 'ASSIGN' | 'REMOVE';
    ruang_id?: string | null;
  }
): Promise<Record<string, unknown>> {
  return callInsforgeRpc('rpc_admin_assign_physical_room_proctor', accessToken, {
    p_sesi_id: input.sesi_id,
    p_physical_room_id: input.physical_room_id,
    p_id_pengawas: input.id_pengawas,
    p_action: input.action,
    p_ruang_id: input.ruang_id ?? null,
  });
}

export async function listAdminRooms(
  accessToken: string,
  params: { search?: string; status?: 'ALL' | 'AKTIF' | 'NONAKTIF'; periodId?: string } = {}
): Promise<AdminRoomRecord[]> {
  const scope = params.periodId === undefined ? '' : `&period_id=eq.${encodeURIComponent(params.periodId)}`;
  const filters = [
    'select=id,ruang_id,nama_ruang,kapasitas,status,kode_ruang,period_id,physical_room_id,nama_ruang_fisik,group_slot,kode_kelompok,nama_kelompok,primary_rombel,primary_grade',
    'archived_at=is.null',
    'order=ruang_id.asc',
  ];
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(
      `or=(ruang_id.ilike.${q},nama_ruang.ilike.${q},nama_ruang_fisik.ilike.${q},primary_rombel.ilike.${q})`
    );
  }

  const [currentPeriod, roomRowsRaw, participantRowsRaw, assignmentRowsRaw, attemptRowsRaw] =
    await Promise.all([
      params.periodId === undefined ? fetchCurrentExamPeriod(accessToken) : Promise.resolve(null),
      queryInsforgeRecords<{
        id: string;
        ruang_id: string;
        nama_ruang: string;
        kapasitas: number;
        status: 'AKTIF' | 'NONAKTIF';
        kode_ruang?: string | null;
        period_id?: string | null;
        physical_room_id?: string | null;
        kode_ruang_fisik?: string | null;
        nama_ruang_fisik?: string | null;
        group_slot?: 'A' | 'B' | null;
        kode_kelompok?: string | null;
        nama_kelompok?: string | null;
        primary_rombel?: string | null;
        primary_grade?: string | null;
      }>(`rooms?${filters.join('&')}${scope}`, accessToken),
      fetchAllInsforgeRecords<{
        sesi_id?: string;
        id_siswa?: string;
        ruang_id: string;
        status: string;
        period_id?: string | null;
      }>(
        'exam_participants?select=sesi_id,id_siswa,ruang_id,status,period_id&status=eq.AKTIF&archived_at=is.null' + scope,
        accessToken
      ),
      queryInsforgeRecords<{ ruang_id: string; status: string; period_id?: string | null }>(
        'proctor_session_assignments?select=ruang_id,status,period_id&status=eq.AKTIF&archived_at=is.null' + scope,
        accessToken
      ),
      queryInsforgeRecords<{ ruang_id: string | null; status: string; period_id?: string | null }>(
        'exam_attempts?select=ruang_id,status,period_id&status=eq.IN_PROGRESS' + scope,
        accessToken
      ),
    ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const roomRows = filterRowsByCurrentPeriod(roomRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const participantRows = filterRowsByCurrentPeriod(participantRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const assignmentRows = filterRowsByCurrentPeriod(assignmentRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const attemptRows = filterRowsByCurrentPeriod(attemptRowsRaw, activePeriodId, 'ACTIVE_ONLY');

  const epCounts = new Map<string, number>();
  const roomSessionStudents = new Map<string, Map<string, Set<string>>>();
  participantRows.forEach((p, idx) => {
    epCounts.set(p.ruang_id, (epCounts.get(p.ruang_id) ?? 0) + 1);
    const sesiKey = p.sesi_id || '__SINGLE__';
    const studentKey = p.id_siswa || `__IDX_${idx}`;
    let perSesi = roomSessionStudents.get(p.ruang_id);
    if (!perSesi) {
      perSesi = new Map<string, Set<string>>();
      roomSessionStudents.set(p.ruang_id, perSesi);
    }
    let stSet = perSesi.get(sesiKey);
    if (!stSet) {
      stSet = new Set<string>();
      perSesi.set(sesiKey, stSet);
    }
    stSet.add(studentKey);
  });
  const proctorCounts = new Map<string, number>();
  for (const a of assignmentRows) {
    proctorCounts.set(a.ruang_id, (proctorCounts.get(a.ruang_id) ?? 0) + 1);
  }
  const activeAttemptCounts = new Map<string, number>();
  for (const at of attemptRows) {
    if (at.ruang_id) {
      activeAttemptCounts.set(at.ruang_id, (activeAttemptCounts.get(at.ruang_id) ?? 0) + 1);
    }
  }

  return roomRows
    .map((r) => {
      const perSesi = roomSessionStudents.get(r.ruang_id);
      let peak = 0;
      let activeSessionsUsed = 0;
      if (perSesi) {
        for (const stSet of perSesi.values()) {
          if (stSet.size > 0) {
            activeSessionsUsed += 1;
            if (stSet.size > peak) peak = stSet.size;
          }
        }
      }
      return {
        ...r,
        assigned_participant_count: epCounts.get(r.ruang_id) ?? 0,
        peak_session_participant_count: peak,
        active_sessions_used: activeSessionsUsed,
        assigned_proctor_count: proctorCounts.get(r.ruang_id) ?? 0,
        active_attempt_count: activeAttemptCounts.get(r.ruang_id) ?? 0,
      };
    })
    .sort(compareGroupRoomsNumerically);
}

export async function saveAdminRoom(
  accessToken: string,
  mode: 'create' | 'edit',
  input: { ruang_id: string; nama_ruang: string; kapasitas: number; status: 'AKTIF' | 'NONAKTIF'; period_id?: string }
): Promise<void> {
  const ruangId = input.ruang_id.trim();
  const namaRuang = input.nama_ruang.trim();
  const kapasitas = Number(input.kapasitas);

  if (!ruangId || !namaRuang) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Kode Ruang dan Nama Ruang wajib diisi.',
      recoveryHint: 'Isi kedua kolom lalu tekan Simpan.',
      isAuthExpired: false,
    });
  }
  if (!Number.isFinite(kapasitas) || kapasitas < 0) {
    throw new InsforgeApiError({
      status: 400,
      code: 'INVALID_CAPACITY',
      userMessage: 'Kapasitas ruang minimal 0 kursi.',
      recoveryHint: 'Masukkan angka kapasitas yang valid (>= 0).',
      isAuthExpired: false,
    });
  }

  if (mode === 'edit' && input.status === 'NONAKTIF') {
    const activeAttempts = await queryInsforgeRecords<{ id: string }>(
      `exam_attempts?select=id&ruang_id=eq.${encodeURIComponent(ruangId)}&status=eq.IN_PROGRESS&limit=1`,
      accessToken
    );
    if (activeAttempts.length > 0) {
      throw new InsforgeApiError({
        status: 409,
        code: 'ROOM_IN_USE',
        userMessage: 'Ruang tidak dapat dinonaktifkan karena sedang dipakai ujian aktif (IN_PROGRESS).',
        recoveryHint: 'Tunggu ujian pada ruang tersebut berakhir sebelum mengubah status menjadi Nonaktif.',
        isAuthExpired: false,
      });
    }
  }

  if (mode === 'create') {
    await mutateInsforgeRecords('rooms', 'POST', accessToken, [
      {
        ruang_id: ruangId,
        nama_ruang: namaRuang,
        kapasitas: Math.floor(kapasitas),
        status: input.status,
        ...(input.period_id === undefined ? {} : { period_id: input.period_id }),
      },
    ]);
    return;
  }

  await mutateInsforgeRecords(
    `rooms?ruang_id=eq.${encodeURIComponent(ruangId)}`,
    'PATCH',
    accessToken,
    {
      nama_ruang: namaRuang,
      kapasitas: Math.floor(kapasitas),
      status: input.status,
    }
  );
}

export async function deleteAdminRoom(accessToken: string, ruangId: string): Promise<void> {
  const [epRows, psaRows, attRows] = await Promise.all([
    queryInsforgeRecords<{ peserta_id: string }>(
      `exam_participants?select=peserta_id&ruang_id=eq.${encodeURIComponent(ruangId)}&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_penugasan: string }>(
      `proctor_session_assignments?select=id_penugasan&ruang_id=eq.${encodeURIComponent(ruangId)}&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id: string }>(
      `exam_attempts?select=id&ruang_id=eq.${encodeURIComponent(ruangId)}&limit=1`,
      accessToken
    ),
  ]);

  if (epRows.length > 0 || psaRows.length > 0 || attRows.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'ROOM_REFERENCED',
      userMessage: 'Ruang sudah memiliki penempatan peserta, penugasan pengawas, atau riwayat ujian.',
      recoveryHint: 'Ubah status ruang menjadi NONAKTIF alih-alih menghapus agar arsip tetap utuh.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords(`rooms?ruang_id=eq.${encodeURIComponent(ruangId)}`, 'DELETE', accessToken);
}

export async function fetchAdminRoomSessionReadiness(
  accessToken: string,
  periodId?: string
): Promise<AuthoritativeReadinessReport | null> {
  const report = await callAuthoritativeReadinessRpc(accessToken, periodId);
  if (periodId !== undefined && report?.period?.period_id !== periodId) throw new Error('Alokasi ruang berasal dari ujian yang berbeda.');
  return report && report.available ? report : null;
}

export async function saveAdminRoomSessionAllocation(
  accessToken: string,
  input: {
    sesi_id: string;
    ruang_id: string;
    allocated_seats?: number | null;
    mode: 'AUTO' | 'MANUAL';
    notes?: string | null;
    period_id?: string;
  }
): Promise<AuthoritativeRoomSessionSlot> {
  return callInsforgeRpc<AuthoritativeRoomSessionSlot>(
    'rpc_admin_set_room_session_allocation',
    accessToken,
    {
      p_sesi_id: input.sesi_id,
      p_ruang_id: input.ruang_id,
      p_allocated_seats: input.mode === 'MANUAL' ? Number(input.allocated_seats ?? 0) : null,
      p_mode: input.mode,
      p_notes: input.notes ?? null,
      ...(input.period_id === undefined ? {} : { p_period_id: input.period_id }),
    }
  );
}

export async function saveAdminPhysicalRoomSessionAllocation(
  accessToken: string,
  input: {
    sesi_id: string;
    physical_room_id: string;
    allocated_seats?: number | null;
    mode: 'AUTO' | 'MANUAL';
    notes?: string | null;
    period_id?: string;
  }
): Promise<AuthoritativePhysicalRoomSessionSlot> {
  return callInsforgeRpc<AuthoritativePhysicalRoomSessionSlot>(
    'rpc_admin_set_physical_room_session_allocation',
    accessToken,
    {
      p_sesi_id: input.sesi_id,
      p_physical_room_id: input.physical_room_id,
      p_allocated_seats: input.mode === 'MANUAL' ? Number(input.allocated_seats ?? 0) : null,
      p_mode: input.mode,
      p_notes: input.notes ?? null,
      ...(input.period_id === undefined ? {} : { p_period_id: input.period_id }),
    }
  );
}

// ============================================================================
// 5. Examination Sessions Administration
// ============================================================================

export async function listAdminScheduleSummaries(accessToken: string, periodId?: string): Promise<AdminExamSessionRecord[]> {
  try {
    const sessions = await callInsforgeRpc<AdminExamSessionRecord[]>('rpc_admin_list_exam_session_summaries', accessToken,
      periodId === undefined ? {} : { p_period_id: periodId });
    return sessions.map((row) => ({ ...row, jam_mulai: row.jam_mulai.slice(0, 5), jam_selesai: row.jam_selesai.slice(0, 5) }));
  } catch (error) {
    if (periodId === undefined && error instanceof InsforgeApiError && error.code === 'FORBIDDEN_RPC') return listAdminSessions(accessToken);
    throw error;
  }
}

export async function listAdminSessions(
  accessToken: string,
  params: { search?: string; status?: 'ALL' | 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI' } = {}
): Promise<AdminExamSessionRecord[]> {
  const filters = [
    'select=id,sesi_id,kode_sesi,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,token,show_score_after_submit,status,period_id',
    'archived_at=is.null',
    'order=tanggal.asc,jam_mulai.asc,sesi_id.asc',
  ];
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(`or=(sesi_id.ilike.${q},kode_sesi.ilike.${q},nama_sesi.ilike.${q},token.ilike.${q})`);
  }

  const [currentPeriod, sessionRowsRaw, epRowsRaw, psaRowsRaw, attemptRowsRaw] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    queryInsforgeRecords<{
      id: string;
      sesi_id: string;
      kode_sesi?: string | null;
      nama_sesi: string;
      tanggal: string;
      jam_mulai: string;
      jam_selesai: string;
      durasi_menit: number;
      token: string;
      show_score_after_submit: boolean;
      status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
      period_id?: string | null;
    }>(`exam_sessions?${filters.join('&')}`, accessToken),
    fetchAllInsforgeRecords<{ sesi_id: string; ruang_id: string; period_id?: string | null }>(
      'exam_participants?select=sesi_id,ruang_id,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    queryInsforgeRecords<{ sesi_id: string; id_pengawas: string; period_id?: string | null }>(
      'proctor_session_assignments?select=sesi_id,id_pengawas,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    queryInsforgeRecords<{ sesi_id: string | null; status: string; period_id?: string | null }>(
      'exam_attempts?select=sesi_id,status,period_id&mode=eq.OFFICIAL',
      accessToken
    ),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const sessionRows = filterRowsByCurrentPeriod(sessionRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const epRows = filterRowsByCurrentPeriod(epRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const psaRows = filterRowsByCurrentPeriod(psaRowsRaw, activePeriodId, 'ACTIVE_ONLY');
  const attemptRows = filterRowsByCurrentPeriod(attemptRowsRaw, activePeriodId, 'ACTIVE_ONLY');

  const epCounts = new Map<string, number>();
  const roomsBySession = new Map<string, Set<string>>();
  for (const ep of epRows) {
    epCounts.set(ep.sesi_id, (epCounts.get(ep.sesi_id) ?? 0) + 1);
    const set = roomsBySession.get(ep.sesi_id) ?? new Set<string>();
    set.add(ep.ruang_id);
    roomsBySession.set(ep.sesi_id, set);
  }
  const procBySession = new Map<string, number>();
  for (const a of psaRows) {
    procBySession.set(a.sesi_id, (procBySession.get(a.sesi_id) ?? 0) + 1);
  }
  const totalAttemptsBySess = new Map<string, number>();
  const activeAttemptsBySess = new Map<string, number>();
  for (const at of attemptRows) {
    if (!at.sesi_id) continue;
    totalAttemptsBySess.set(at.sesi_id, (totalAttemptsBySess.get(at.sesi_id) ?? 0) + 1);
    if (at.status === 'IN_PROGRESS') {
      activeAttemptsBySess.set(at.sesi_id, (activeAttemptsBySess.get(at.sesi_id) ?? 0) + 1);
    }
  }

  return sessionRows
    .map((s) => ({
      ...s,
      jam_mulai: String(s.jam_mulai ?? '').slice(0, 5),
      jam_selesai: String(s.jam_selesai ?? '').slice(0, 5),
      participant_count: epCounts.get(s.sesi_id) ?? 0,
      room_count: roomsBySession.get(s.sesi_id)?.size ?? 0,
      proctor_count: procBySession.get(s.sesi_id) ?? 0,
      active_attempt_count: activeAttemptsBySess.get(s.sesi_id) ?? 0,
      total_attempt_count: totalAttemptsBySess.get(s.sesi_id) ?? 0,
    }))
    .sort(compareSessionsChronologically);
}

export async function saveAdminSession(
  accessToken: string,
  mode: 'create' | 'edit',
  input: {
    sesi_id: string;
    nama_sesi: string;
    tanggal: string;
    jam_mulai: string;
    jam_selesai: string;
    durasi_menit: number;
    token: string;
    show_score_after_submit: boolean;
    status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
    period_id?: string;
  }
): Promise<void> {
  const sesiId = input.sesi_id.trim();
  const namaSesi = input.nama_sesi.trim();
  const token = input.token.trim().toUpperCase();
  const jamMulai = input.jam_mulai.trim().length === 5 ? `${input.jam_mulai.trim()}:00` : input.jam_mulai.trim();
  const jamSelesai =
    input.jam_selesai.trim().length === 5 ? `${input.jam_selesai.trim()}:00` : input.jam_selesai.trim();
  const durasi = Number(input.durasi_menit);

  if (!sesiId || !namaSesi || !input.tanggal || !jamMulai || !jamSelesai || !token) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Kode Sesi, Nama Sesi, Tanggal, Jam Mulai/Selesai, dan Kode Masuk Ujian wajib diisi.',
      recoveryHint: 'Lengkapi seluruh kolom jadwal sesi.',
      isAuthExpired: false,
    });
  }
  if (!Number.isFinite(durasi) || durasi < 1 || durasi > 600) {
    throw new InsforgeApiError({
      status: 400,
      code: 'INVALID_DURATION',
      userMessage: 'Durasi ujian harus antara 1 sampai 600 menit.',
      recoveryHint: 'Ubah angka durasi ke rentang wajar (mis. 60 atau 90 menit).',
      isAuthExpired: false,
    });
  }
  if (jamSelesai < jamMulai) {
    throw new InsforgeApiError({
      status: 400,
      code: 'INVALID_TIME_WINDOW',
      userMessage: 'Jam selesai tidak boleh lebih awal dari jam mulai.',
      recoveryHint: 'Periksa format 24-jam (WIB) untuk jam mulai dan jam selesai.',
      isAuthExpired: false,
    });
  }

  if (mode === 'edit') {
    const explicitPeriod = input.period_id === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.period_id)}`;
    const [currentArr, attemptRows] = await Promise.all([
      queryInsforgeRecords<{
        status: string;
        durasi_menit: number;
        tanggal: string;
        jam_mulai: string;
        jam_selesai: string;
      }>(`exam_sessions?select=status,durasi_menit,tanggal,jam_mulai,jam_selesai&sesi_id=eq.${encodeURIComponent(sesiId)}${explicitPeriod}&limit=1`, accessToken),
      queryInsforgeRecords<{ status: string }>(
        `exam_attempts?select=status&sesi_id=eq.${encodeURIComponent(sesiId)}`,
        accessToken
      ),
    ]);

    const current = currentArr[0];
    if (input.period_id !== undefined && !current) {
      throw new Error('Sesi yang dipilih tidak ditemukan pada ujian ini.');
    }
    const hasActiveAttempts = attemptRows.some((a) => a.status === 'IN_PROGRESS');
    const hasAnyAttempts = attemptRows.length > 0;

    if (current?.status === 'SELESAI' && input.status !== 'SELESAI') {
      throw new InsforgeApiError({
        status: 409,
        code: 'SESSION_FINALIZED',
        userMessage: 'Sesi yang sudah berstatus SELESAI tidak dapat dibuka kembali secara langsung.',
        recoveryHint: 'Buat jadwal sesi baru atau susulan jika ingin membuka ulang pelaksanaan.',
        isAuthExpired: false,
      });
    }
    if (hasActiveAttempts && (Number(durasi) !== Number(current?.durasi_menit) || input.tanggal !== current?.tanggal)) {
      throw new InsforgeApiError({
        status: 409,
        code: 'SESSION_ACTIVE_LOCKED',
        userMessage: 'Tanggal dan durasi tidak dapat diubah saat peserta sedang mengerjakan ujian (IN_PROGRESS).',
        recoveryHint: 'Hanya status atau catatan operasional aman yang dapat diperbarui saat sesi berlangsung.',
        isAuthExpired: false,
      });
    }
    if (hasAnyAttempts && input.status === 'DRAFT') {
      throw new InsforgeApiError({
        status: 409,
        code: 'SESSION_HAS_ATTEMPTS',
        userMessage: 'Sesi yang sudah memiliki riwayat pengerjaan peserta tidak dapat dikembalikan ke DRAFT.',
        recoveryHint: 'Gunakan status NONAKTIF atau SELESAI untuk menutup akses.',
        isAuthExpired: false,
      });
    }
  }

  if (mode === 'create') {
    await mutateInsforgeRecords('exam_sessions', 'POST', accessToken, [
      {
        sesi_id: sesiId,
        nama_sesi: namaSesi,
        tanggal: input.tanggal,
        jam_mulai: jamMulai,
        jam_selesai: jamSelesai,
        durasi_menit: Math.floor(durasi),
        token,
        show_score_after_submit: input.show_score_after_submit,
        status: input.status,
        ...(input.period_id === undefined ? {} : { period_id: input.period_id }),
      },
    ]);
    return;
  }

  await mutateInsforgeRecords(
    `exam_sessions?sesi_id=eq.${encodeURIComponent(sesiId)}${input.period_id === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.period_id)}`}`,
    'PATCH',
    accessToken,
    {
      nama_sesi: namaSesi,
      tanggal: input.tanggal,
      jam_mulai: jamMulai,
      jam_selesai: jamSelesai,
      durasi_menit: Math.floor(durasi),
      token,
      show_score_after_submit: input.show_score_after_submit,
      status: input.status,
    }
  );
}

// ============================================================================
// 6. Participants & Bulk Class Placement + Practice Assignments
// ============================================================================

export async function listAdminParticipants(
  accessToken: string,
  params: {
    sesi_id?: string;
    ruang_id?: string;
    physical_room_id?: string;
    kelas?: string;
    search?: string;
    page?: number;
    pageSize?: number;
    periodId?: string;
  } = {}
): Promise<PaginatedResult<AdminParticipantRecord>> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(50, Math.max(5, params.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  // Prefer server-side canonical pagination RPC (`rpc_admin_list_participants`) for exact
  // chronological session -> numeric room -> academic class -> student name ordering across pages.
  try {
    const rpcRes = await callInsforgeRpc<{
      rows?: AdminParticipantRecord[];
      total_count?: number;
      page?: number;
      page_size?: number;
      total_pages?: number;
    }>('rpc_admin_list_participants', accessToken, {
      p_sesi_id: params.sesi_id || 'ALL',
      p_physical_room_id: params.physical_room_id || 'ALL',
      p_ruang_id: params.ruang_id || 'ALL',
      p_kelas: params.kelas || 'ALL',
      p_search: params.search || '',
      p_page: page,
      p_page_size: pageSize,
      ...(params.periodId === undefined ? {} : { p_period_id: params.periodId }),
    });
    if (rpcRes && Array.isArray(rpcRes.rows)) {
      const total = Number(rpcRes.total_count ?? rpcRes.rows.length);
      return {
        rows: rpcRes.rows,
        totalCount: total,
        page: Number(rpcRes.page ?? page),
        pageSize: Number(rpcRes.page_size ?? pageSize),
        totalPages: Math.max(1, Number(rpcRes.total_pages ?? Math.ceil(total / pageSize))),
      };
    }
  } catch (err) {
    if (params.periodId !== undefined || (err instanceof InsforgeApiError && (err.isAuthExpired || err.status === 403))) {
      throw err;
    }
    // Fallback to direct PostgREST queries only when RPC is unavailable (e.g. legacy mock tests)
  }

  if (params.periodId !== undefined) throw new Error('Daftar peserta untuk ujian yang dipilih belum tersedia.');
  const currentPeriod = await fetchCurrentExamPeriod(accessToken);
  const postgrestInList = (items: string[]) =>
    items.map((item) => `"${item.replace(/"/g, '')}"`).join(',');

  let allowedStudentIds: string[] | null = null;
  if (params.kelas && params.kelas !== 'ALL') {
    const stFilterRows = await fetchAllInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&kelas=eq.${encodeURIComponent(params.kelas)}`,
      accessToken
    );
    allowedStudentIds = stFilterRows.map((s) => s.id_siswa);
    if (allowedStudentIds.length === 0) {
      return { rows: [], totalCount: 0, page, pageSize, totalPages: 1 };
    }
  }

  let allowedRoomIds: string[] | null = null;
  if (params.physical_room_id && params.physical_room_id !== 'ALL') {
    const prRooms = await queryInsforgeRecords<{ ruang_id: string }>(
      `rooms?select=ruang_id&physical_room_id=eq.${encodeURIComponent(params.physical_room_id)}&archived_at=is.null`,
      accessToken
    );
    allowedRoomIds = prRooms.map((r) => r.ruang_id);
    if (allowedRoomIds.length === 0) {
      return { rows: [], totalCount: 0, page, pageSize, totalPages: 1 };
    }
  }

  const filters = [
    'select=id,peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,status,pilihan_status,period_id',
    'archived_at=is.null',
    'order=sesi_id.asc,ruang_id.asc,peserta_id.asc',
    `limit=${pageSize}`,
    `offset=${offset}`,
  ];
  if (currentPeriod?.period_id) {
    filters.push(`period_id=eq.${encodeURIComponent(currentPeriod.period_id)}`);
  }
  if (params.sesi_id && params.sesi_id !== 'ALL') {
    filters.push(`sesi_id=eq.${encodeURIComponent(params.sesi_id)}`);
  }
  if (params.ruang_id && params.ruang_id !== 'ALL') {
    filters.push(`ruang_id=eq.${encodeURIComponent(params.ruang_id)}`);
  } else if (allowedRoomIds) {
    filters.push(`ruang_id=in.(${encodeURIComponent(postgrestInList(allowedRoomIds))})`);
  }
  if (allowedStudentIds) {
    filters.push(`id_siswa=in.(${encodeURIComponent(postgrestInList(allowedStudentIds))})`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(`or=(id_siswa.ilike.${q},peserta_id.ilike.${q},paket_id.ilike.${q},mapel.ilike.${q})`);
  }

  const { rows, totalCount } = await queryInsforgeRecordsWithCount<{
    id: string;
    peserta_id: string;
    sesi_id: string;
    id_siswa: string;
    paket_id: string;
    mapel: string;
    ruang_id: string;
    status: 'AKTIF' | 'NONAKTIF';
    pilihan_status: string;
    period_id?: string | null;
  }>(`exam_participants?${filters.join('&')}`, accessToken);

  if (rows.length === 0) {
    return {
      rows: [],
      totalCount,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
    };
  }

  const studentIds = Array.from(new Set(rows.map((r) => r.id_siswa)));
  const roomIds = Array.from(new Set(rows.map((r) => r.ruang_id)));
  const sesiIds = Array.from(new Set(rows.map((r) => r.sesi_id)));

  const [studentRows, roomRows, attemptRowsRaw] = await Promise.all([
    queryInsforgeRecords<{ id_siswa: string; nis: string | null; nama: string; kelas: string }>(
      `students?select=id_siswa,nis,nama,kelas&id_siswa=in.(${encodeURIComponent(postgrestInList(studentIds))})`,
      accessToken
    ),
    queryInsforgeRecords<{
      ruang_id: string;
      nama_ruang: string;
      physical_room_id?: string | null;
      nama_ruang_fisik?: string | null;
    }>(
      `rooms?select=ruang_id,nama_ruang,physical_room_id,nama_ruang_fisik&ruang_id=in.(${encodeURIComponent(postgrestInList(roomIds))})`,
      accessToken
    ),
    queryInsforgeRecords<{
      sesi_id: string;
      id_siswa: string;
      paket_id: string;
      status: string;
      period_id?: string | null;
    }>(
      `exam_attempts?select=sesi_id,id_siswa,paket_id,status,period_id&mode=eq.OFFICIAL&sesi_id=in.(${encodeURIComponent(postgrestInList(sesiIds))})`,
      accessToken
    ),
  ]);

  const attemptRows = filterRowsByCurrentPeriod(
    attemptRowsRaw,
    currentPeriod?.period_id ?? null,
    'ACTIVE_ONLY'
  );

  const stMap = new Map(studentRows.map((s) => [s.id_siswa, s]));
  const rmMap = new Map(roomRows.map((r) => [r.ruang_id, r]));
  const atMap = new Map(attemptRows.map((a) => [`${a.sesi_id}::${a.id_siswa}::${a.paket_id}`, a.status]));

  return {
    rows: rows
      .map((r) => {
        const st = stMap.get(r.id_siswa);
        const rm = rmMap.get(r.ruang_id);
        const attemptStatus = atMap.get(`${r.sesi_id}::${r.id_siswa}::${r.paket_id}`) ?? null;
        return {
          ...r,
          student_nama: st?.nama || r.id_siswa,
          student_nis: st?.nis ?? null,
          student_kelas: st?.kelas || '-',
          room_nama: rm?.nama_ruang || r.ruang_id,
          physical_room_id: rm?.physical_room_id ?? null,
          room_fisik_nama: rm?.nama_ruang_fisik ?? null,
          has_historical_attempt: Boolean(attemptStatus),
          attempt_status: attemptStatus,
        };
      })
      .sort(
        (a, b) =>
          compareSessionsChronologically(a, b) ||
          compareGroupRoomsNumerically(
            { ruang_id: a.ruang_id, nama_ruang: a.room_nama, physical_room_id: a.physical_room_id, nama_ruang_fisik: a.room_fisik_nama },
            { ruang_id: b.ruang_id, nama_ruang: b.room_nama, physical_room_id: b.physical_room_id, nama_ruang_fisik: b.room_fisik_nama }
          ) ||
          compareStudentsCanonically(a, b)
      ),
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export async function listFilteredParticipantTargets(
  accessToken: string,
  params: {
    sesi_id?: string;
    ruang_id?: string;
    physical_room_id?: string;
    kelas?: string;
    search?: string;
    periodId?: string;
  } = {}
): Promise<Array<{ peserta_id: string; id_siswa: string; sesi_id: string; ruang_id: string }>> {
  const periodId = params.periodId ?? (await fetchCurrentExamPeriod(accessToken))?.period_id;
  const postgrestInList = (items: string[]) =>
    items.map((item) => `"${item.replace(/"/g, '')}"`).join(',');

  const filters = [
    'select=peserta_id,id_siswa,sesi_id,ruang_id',
    'archived_at=is.null',
    'order=sesi_id.asc,ruang_id.asc,peserta_id.asc',
  ];
  if (periodId) {
    filters.push(`period_id=eq.${encodeURIComponent(periodId)}`);
  }
  if (params.sesi_id && params.sesi_id !== 'ALL') {
    filters.push(`sesi_id=eq.${encodeURIComponent(params.sesi_id)}`);
  }
  if (params.kelas && params.kelas !== 'ALL') {
    const stRows = await fetchAllInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&kelas=eq.${encodeURIComponent(params.kelas)}`,
      accessToken
    );
    if (stRows.length === 0) return [];
    filters.push(`id_siswa=in.(${encodeURIComponent(postgrestInList(stRows.map((s) => s.id_siswa)))})`);
  }
  if (params.ruang_id && params.ruang_id !== 'ALL') {
    filters.push(`ruang_id=eq.${encodeURIComponent(params.ruang_id)}`);
  } else if (params.physical_room_id && params.physical_room_id !== 'ALL') {
    const prRooms = await queryInsforgeRecords<{ ruang_id: string }>(
      `rooms?select=ruang_id&physical_room_id=eq.${encodeURIComponent(params.physical_room_id)}&archived_at=is.null`,
      accessToken
    );
    if (prRooms.length === 0) return [];
    filters.push(`ruang_id=in.(${encodeURIComponent(postgrestInList(prRooms.map((r) => r.ruang_id)))})`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(`or=(id_siswa.ilike.${q},peserta_id.ilike.${q},paket_id.ilike.${q},mapel.ilike.${q})`);
  }
  const allTargets = await fetchAllInsforgeRecords<{
    peserta_id: string;
    id_siswa: string;
    sesi_id: string;
    ruang_id: string;
  }>(`exam_participants?${filters.join('&')}`, accessToken);
  return allTargets.sort(
    (a, b) =>
      compareSessionsChronologically(a, b) ||
      compareGroupRoomsNumerically(a, b) ||
      compareNaturalText(a.peserta_id, b.peserta_id)
  );
}

export async function listAdminExpectedExamRequirements(
  accessToken: string, periodId?: string
): Promise<AdminExpectedExamRequirementRecord[]> {
  try {
    const scope = periodId ?? (await fetchCurrentExamPeriod(accessToken))?.period_id;
    const periodFilter = scope
      ? `&period_id=eq.${encodeURIComponent(scope)}`
      : '';
    return await fetchAllInsforgeRecords<AdminExpectedExamRequirementRecord>(
      `expected_exam_requirements?select=id,period_id,sesi_id,rombel,grade,subject_label,expected_paket_ids,expected_student_count,status&status=eq.AKTIF${periodFilter}`,
      accessToken
    );
  } catch (error) {
    if (periodId !== undefined) throw error;
    return [];
  }
}

export async function updateAdminExamParticipantViaRpc(
  accessToken: string,
  input: UpdateAdminExamParticipantInput
): Promise<UpdateAdminExamParticipantResult> {
  const res = await callInsforgeRpc<UpdateAdminExamParticipantResult>(
    'rpc_admin_update_exam_participant',
    accessToken,
    {
      p_peserta_id: input.pesertaId,
      p_target_sesi_id: input.targetSesiId,
      p_target_ruang_id: input.targetRuangId,
      p_target_paket_id: input.targetPaketId ?? null,
      p_target_status: input.targetStatus,
      p_reason: input.reason.trim(),
      p_expected_updated_at: input.expectedUpdatedAt ?? null,
    }
  );
  clearInFlightAdminReadinessRequests();
  return res;
}

export async function bulkUpdateParticipantsPackage(
  accessToken: string,
  input: { pesertaIds: string[]; targetPaketId: string; periodId?: string }
): Promise<{ updatedCount: number; skippedAttemptCount: number }> {
  const uniqueIds = Array.from(new Set(input.pesertaIds.map((p) => p.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { updatedCount: 0, skippedAttemptCount: 0 };
  const scope = input.periodId === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.periodId)}`;

  const pkgRows = await queryInsforgeRecords<{ paket_id: string; mapel: string; status: string }>(
    `question_packages?select=paket_id,mapel,status&paket_id=eq.${encodeURIComponent(input.targetPaketId)}&archived_at=is.null&limit=1` + scope,
    accessToken
  );
  const pkg = pkgRows[0];
  if (!pkg || pkg.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'PACKAGE_NOT_ACTIVE',
      userMessage: 'Paket tujuan wajib berstatus AKTIF sebelum diterapkan ke peserta.',
      recoveryHint: 'Pilih paket soal yang sudah aktif.',
      isAuthExpired: false,
    });
  }

  const eligibleIds: string[] = [];
  let skippedAttemptCount = 0;

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const rows = await queryInsforgeRecords<{
      peserta_id: string;
      sesi_id: string;
      id_siswa: string;
      paket_id: string;
    }>(
      `exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id&peserta_id=in.(${encodeURIComponent(inExpr)})` + scope,
      accessToken
    );
    const sesiList = Array.from(new Set(rows.map((r) => r.sesi_id)));
    const stuList = Array.from(new Set(rows.map((r) => r.id_siswa)));
    const attempts =
      sesiList.length && stuList.length
        ? await queryInsforgeRecords<{ sesi_id: string; id_siswa: string; paket_id: string }>(
            `exam_attempts?select=sesi_id,id_siswa,paket_id&mode=eq.OFFICIAL&sesi_id=in.(${encodeURIComponent(sesiList.map((s) => `"${s}"`).join(','))})&id_siswa=in.(${encodeURIComponent(stuList.map((s) => `"${s}"`).join(','))})`,
            accessToken
          )
        : [];
    const attemptSet = new Set(attempts.map((a) => `${a.sesi_id}::${a.id_siswa}::${a.paket_id}`));
    for (const r of rows) {
      if (attemptSet.has(`${r.sesi_id}::${r.id_siswa}::${r.paket_id}`)) {
        skippedAttemptCount += 1;
      } else {
        eligibleIds.push(r.peserta_id);
      }
    }
  }

  for (let i = 0; i < eligibleIds.length; i += 50) {
    const chunk = eligibleIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `exam_participants?peserta_id=in.(${encodeURIComponent(inExpr)})` + scope,
      'PATCH',
      accessToken,
      { paket_id: pkg.paket_id, mapel: pkg.mapel }
    );
  }

  return { updatedCount: eligibleIds.length, skippedAttemptCount };
}

export async function bulkRemoveParticipantsSafely(
  accessToken: string,
  input: { pesertaIds: string[]; periodId?: string }
): Promise<{ deletedCount: number; skippedHistoricalCount: number }> {
  const uniqueIds = Array.from(new Set(input.pesertaIds.map((p) => p.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { deletedCount: 0, skippedHistoricalCount: 0 };
  const scope = input.periodId === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.periodId)}`;

  const eligibleIds: string[] = [];
  let skippedHistoricalCount = 0;

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const rows = await queryInsforgeRecords<{
      peserta_id: string;
      sesi_id: string;
      id_siswa: string;
      paket_id: string;
    }>(
      `exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id&peserta_id=in.(${encodeURIComponent(inExpr)})` + scope,
      accessToken
    );
    const sesiList = Array.from(new Set(rows.map((r) => r.sesi_id)));
    const stuList = Array.from(new Set(rows.map((r) => r.id_siswa)));
    const attempts =
      sesiList.length && stuList.length
        ? await queryInsforgeRecords<{ sesi_id: string; id_siswa: string; paket_id: string }>(
            `exam_attempts?select=sesi_id,id_siswa,paket_id&mode=eq.OFFICIAL&sesi_id=in.(${encodeURIComponent(sesiList.map((s) => `"${s}"`).join(','))})&id_siswa=in.(${encodeURIComponent(stuList.map((s) => `"${s}"`).join(','))})`,
            accessToken
          )
        : [];
    const attemptSet = new Set(attempts.map((a) => `${a.sesi_id}::${a.id_siswa}::${a.paket_id}`));
    for (const r of rows) {
      if (attemptSet.has(`${r.sesi_id}::${r.id_siswa}::${r.paket_id}`)) {
        skippedHistoricalCount += 1;
      } else {
        eligibleIds.push(r.peserta_id);
      }
    }
  }

  for (let i = 0; i < eligibleIds.length; i += 50) {
    const chunk = eligibleIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `exam_participants?peserta_id=in.(${encodeURIComponent(inExpr)})` + scope,
      'DELETE',
      accessToken
    );
  }

  return { deletedCount: eligibleIds.length, skippedHistoricalCount };
}

export async function placeSingleExamParticipant(
  accessToken: string,
  input: { sesi_id: string; id_siswa: string; paket_id: string; ruang_id: string; period_id?: string }
): Promise<void> {
  const [pkgRows, roomRows, sessionRows, roomOccupants, dupRows] = await Promise.all([
    queryInsforgeRecords<{ paket_id: string; mapel: string; status: string }>(
      `question_packages?select=paket_id,mapel,status&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ ruang_id: string; kapasitas: number; status: string }>(
      `rooms?select=ruang_id,kapasitas,status&ruang_id=eq.${encodeURIComponent(input.ruang_id)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ sesi_id: string; status: string }>(
      `exam_sessions?select=sesi_id,status&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ peserta_id: string }>(
      `exam_participants?select=peserta_id&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&ruang_id=eq.${encodeURIComponent(input.ruang_id)}&status=eq.AKTIF&archived_at=is.null`,
      accessToken
    ),
    queryInsforgeRecords<{ peserta_id: string }>(
      `exam_participants?select=peserta_id&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&id_siswa=eq.${encodeURIComponent(input.id_siswa)}&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null&limit=1`,
      accessToken
    ),
  ]);

  const pkg = pkgRows[0];
  const room = roomRows[0];
  const sess = sessionRows[0];

  if (!sess) {
    throw new InsforgeApiError({
      status: 404,
      code: 'SESSION_NOT_FOUND',
      userMessage: 'Sesi ujian yang dipilih tidak ditemukan.',
      recoveryHint: 'Muat ulang daftar sesi terlebih dahulu.',
      isAuthExpired: false,
    });
  }
  if (!pkg || pkg.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'PACKAGE_NOT_ACTIVE',
      userMessage: 'Peserta hanya boleh ditempatkan pada paket soal berstatus AKTIF.',
      recoveryHint: 'Pilih paket soal aktif atau lengkapi butir soalnya terlebih dahulu.',
      isAuthExpired: false,
    });
  }
  if (!room || room.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'ROOM_NOT_ACTIVE',
      userMessage: 'Ruang ujian yang dipilih belum aktif atau tidak ditemukan.',
      recoveryHint: 'Pilih ruang berstatus AKTIF.',
      isAuthExpired: false,
    });
  }
  if (dupRows.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_PARTICIPANT',
      userMessage: 'Siswa tersebut sudah terdaftar pada sesi dan paket soal yang sama.',
      recoveryHint: 'Gunakan opsi Pindah Ruang jika ingin mengubah ruang ujiannya.',
      isAuthExpired: false,
    });
  }
  if (roomOccupants.length + 1 > room.kapasitas) {
    throw new InsforgeApiError({
      status: 409,
      code: 'ROOM_CAPACITY_EXCEEDED',
      userMessage: `Kapasitas ruang "${room.ruang_id}" penuh (${roomOccupants.length}/${room.kapasitas} kursi terisi pada sesi ini).`,
      recoveryHint: 'Pilih ruang lain atau tambah kapasitas kursi ruang.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords('exam_participants', 'POST', accessToken, [
    {
      peserta_id: makeScopedId('PST', `${input.sesi_id}_${input.id_siswa}`),
      sesi_id: input.sesi_id,
      id_siswa: input.id_siswa,
      paket_id: input.paket_id,
      mapel: pkg.mapel,
      ruang_id: input.ruang_id,
      status: 'AKTIF',
      pilihan_status: 'AKTIF',
      ...(input.period_id === undefined ? {} : { period_id: input.period_id }),
    },
  ]);
}

export interface BulkPlacementPreview {
  kelas: string;
  totalActiveStudentsInClass: number;
  eligibleToAddCount: number;
  alreadyPlacedCount: number;
  roomCapacity: number;
  currentRoomOccupancy: number;
  exceedsCapacity: boolean;
  eligibleStudents: Array<{ id_siswa: string; nama: string }>;
  mapel: string;
}

type BulkClassPlacementInput = { sesi_id: string; kelas: string; paket_id: string; ruang_id: string; period_id?: string };

export async function previewBulkClassPlacement(
  accessToken: string,
  input: BulkClassPlacementInput
): Promise<BulkPlacementPreview> {
  const scope = input.period_id === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.period_id)}`;
  if (scope) {
    const sessions = await queryInsforgeRecords<{ sesi_id: string }>(
      `exam_sessions?select=sesi_id&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&archived_at=is.null&limit=1` + scope,
      accessToken
    );
    if (sessions.length !== 1) throw new Error('Sesi penempatan di luar ujian yang dipilih.');
  }
  const [classStudents, pkgRows, roomRows, existingInSession, roomOccupants] = await Promise.all([
    fetchAllInsforgeRecords<{ id_siswa: string; nama: string }>(
      `students?select=id_siswa,nama&kelas=eq.${encodeURIComponent(input.kelas)}&status=eq.AKTIF&order=nama.asc,id_siswa.asc`,
      accessToken
    ),
    queryInsforgeRecords<{ paket_id: string; mapel: string; status: string }>(
      `question_packages?select=paket_id,mapel,status&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null&limit=1` + scope,
      accessToken
    ),
    queryInsforgeRecords<{ ruang_id: string; kapasitas: number; status: string }>(
      `rooms?select=ruang_id,kapasitas,status&ruang_id=eq.${encodeURIComponent(input.ruang_id)}&archived_at=is.null&limit=1` + scope,
      accessToken
    ),
    fetchAllInsforgeRecords<{ id_siswa: string }>(
      `exam_participants?select=id_siswa&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null&order=peserta_id.asc` + scope,
      accessToken
    ),
    fetchAllInsforgeRecords<{ peserta_id: string }>(
      `exam_participants?select=peserta_id&sesi_id=eq.${encodeURIComponent(input.sesi_id)}&ruang_id=eq.${encodeURIComponent(input.ruang_id)}&status=eq.AKTIF&archived_at=is.null&order=peserta_id.asc` + scope,
      accessToken
    ),
  ]);

  const pkg = pkgRows[0];
  const room = roomRows[0];
  if (!pkg || pkg.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'PACKAGE_NOT_ACTIVE',
      userMessage: 'Paket soal harus berstatus AKTIF sebelum penempatan kelas.',
      recoveryHint: 'Pilih paket aktif pada dropdown.',
      isAuthExpired: false,
    });
  }
  if (!room || room.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'ROOM_NOT_ACTIVE',
      userMessage: 'Ruang tujuan harus berstatus AKTIF.',
      recoveryHint: 'Aktifkan ruang atau pilih ruang lain.',
      isAuthExpired: false,
    });
  }

  const placedSet = new Set(existingInSession.map((e) => e.id_siswa));
  const eligible = classStudents.filter((s) => !placedSet.has(s.id_siswa));
  const alreadyPlacedCount = classStudents.length - eligible.length;
  const projected = roomOccupants.length + eligible.length;

  return {
    kelas: input.kelas,
    totalActiveStudentsInClass: classStudents.length,
    eligibleToAddCount: eligible.length,
    alreadyPlacedCount,
    roomCapacity: room.kapasitas,
    currentRoomOccupancy: roomOccupants.length,
    exceedsCapacity: projected > room.kapasitas,
    eligibleStudents: eligible,
    mapel: pkg.mapel,
  };
}

export async function commitBulkClassPlacement(
  accessToken: string,
  input: BulkClassPlacementInput
): Promise<{ insertedCount: number; alreadyPlacedCount: number }> {
  const preview = await previewBulkClassPlacement(accessToken, input);
  if (preview.eligibleToAddCount === 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'NO_ELIGIBLE_STUDENTS',
      userMessage:
        preview.totalActiveStudentsInClass === 0
          ? `Tidak ditemukan siswa aktif pada kelas "${input.kelas}".`
          : `Seluruh siswa kelas "${input.kelas}" (${preview.alreadyPlacedCount} orang) sudah terdaftar pada sesi dan paket ini.`,
      recoveryHint: 'Pilih kelas, paket, atau sesi lain.',
      isAuthExpired: false,
    });
  }
  if (preview.exceedsCapacity) {
    throw new InsforgeApiError({
      status: 409,
      code: 'ROOM_CAPACITY_EXCEEDED',
      userMessage: `Kapasitas ruang tidak cukup (${preview.currentRoomOccupancy + preview.eligibleToAddCount} melebihi kapasitas ${preview.roomCapacity} kursi).`,
      recoveryHint: 'Pilih ruang dengan kapasitas lebih besar atau pecah penempatan.',
      isAuthExpired: false,
    });
  }

  const batchId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 6).toUpperCase()
      : Date.now().toString(36).toUpperCase();

  const rowsToInsert = preview.eligibleStudents.map((st, idx) => ({
    peserta_id: `PST-${input.sesi_id.replace(/[^A-Za-z0-9_-]/g, '')}-${batchId}-${String(idx + 1).padStart(3, '0')}`,
    sesi_id: input.sesi_id,
    id_siswa: st.id_siswa,
    paket_id: input.paket_id,
    mapel: preview.mapel,
    ruang_id: input.ruang_id,
    status: 'AKTIF',
    pilihan_status: 'AKTIF',
    ...(input.period_id === undefined ? {} : { period_id: input.period_id }),
  }));

  await mutateInsforgeRecords('exam_participants', 'POST', accessToken, rowsToInsert);
  return {
    insertedCount: rowsToInsert.length,
    alreadyPlacedCount: preview.alreadyPlacedCount,
  };
}

export async function updateExamParticipantAssignment(
  accessToken: string,
  participant: AdminParticipantRecord,
  patch: { ruang_id?: string; status?: 'AKTIF' | 'NONAKTIF' }
): Promise<void> {
  if (participant.has_historical_attempt && patch.ruang_id && patch.ruang_id !== participant.ruang_id) {
    if (participant.attempt_status === 'IN_PROGRESS') {
      throw new InsforgeApiError({
        status: 409,
        code: 'PARTICIPANT_IN_PROGRESS',
        userMessage: 'Ruang peserta yang sedang mengerjakan ujian aktif tidak boleh dipindahkan.',
        recoveryHint: 'Tunggu peserta selesai atau gunakan Reset dari menu Pengawasan.',
        isAuthExpired: false,
      });
    }
  }

  if (patch.ruang_id && patch.ruang_id !== participant.ruang_id) {
    const [roomRows, occupants] = await Promise.all([
      queryInsforgeRecords<{ ruang_id: string; kapasitas: number; status: string }>(
        `rooms?select=ruang_id,kapasitas,status&ruang_id=eq.${encodeURIComponent(patch.ruang_id)}&archived_at=is.null&limit=1`,
        accessToken
      ),
      queryInsforgeRecords<{ peserta_id: string }>(
        `exam_participants?select=peserta_id&sesi_id=eq.${encodeURIComponent(participant.sesi_id)}&ruang_id=eq.${encodeURIComponent(patch.ruang_id)}&status=eq.AKTIF&archived_at=is.null`,
        accessToken
      ),
    ]);
    const room = roomRows[0];
    if (!room || room.status !== 'AKTIF') {
      throw new InsforgeApiError({
        status: 400,
        code: 'ROOM_NOT_ACTIVE',
        userMessage: 'Ruang tujuan belum berstatus AKTIF.',
        recoveryHint: 'Pilih ruang aktif lain.',
        isAuthExpired: false,
      });
    }
    if (occupants.length + 1 > room.kapasitas) {
      throw new InsforgeApiError({
        status: 409,
        code: 'ROOM_CAPACITY_EXCEEDED',
        userMessage: `Ruang tujuan "${room.ruang_id}" sudah penuh (${occupants.length}/${room.kapasitas}).`,
        recoveryHint: 'Pilih ruang lain dengan kursi tersedia.',
        isAuthExpired: false,
      });
    }
  }

  await mutateInsforgeRecords(
    `exam_participants?peserta_id=eq.${encodeURIComponent(participant.peserta_id)}`,
    'PATCH',
    accessToken,
    patch
  );
}

export async function removeExamParticipantSafely(
  accessToken: string,
  participant: AdminParticipantRecord
): Promise<void> {
  if (participant.has_historical_attempt) {
    throw new InsforgeApiError({
      status: 409,
      code: 'PARTICIPANT_HAS_HISTORY',
      userMessage: 'Peserta sudah memiliki riwayat pengerjaan atau nilai ujian.',
      recoveryHint: 'Gunakan ubah status menjadi NONAKTIF agar catatan sejarah ujian tidak terganggu.',
      isAuthExpired: false,
    });
  }
  await mutateInsforgeRecords(
    `exam_participants?peserta_id=eq.${encodeURIComponent(participant.peserta_id)}`,
    'DELETE',
    accessToken
  );
}

export async function moveStudentStablePlacement(
  accessToken: string,
  input: {
    studentIds: string[];
    targetRuangId: string;
    onlyFutureSessions?: boolean;
    allowOvercapacity?: boolean;
    periodId?: string;
  }
): Promise<{
  moved_students: number;
  updated_placements: number;
  target_ruang_id: string;
  target_physical_room_id: string;
  target_physical_room_name: string;
}> {
  return callInsforgeRpc('rpc_admin_move_student_stable_placement', accessToken, {
    p_student_ids: input.studentIds,
    p_target_ruang_id: input.targetRuangId,
    p_only_future_sessions: input.onlyFutureSessions ?? true,
    p_allow_overcapacity: input.allowOvercapacity ?? false,
    ...(input.periodId === undefined ? {} : { p_period_id: input.periodId }),
  });
}

export async function listAdminPracticeAssignments(
  accessToken: string
): Promise<AdminPracticeAssignmentRecord[]> {
  const [rows, stRows, pkgRows] = await Promise.all([
    queryInsforgeRecords<{
      id: string;
      id_penugasan: string;
      id_siswa: string;
      paket_id: string;
      status: 'AKTIF' | 'NONAKTIF';
    }>('practice_package_assignments?select=id,id_penugasan,id_siswa,paket_id,status&archived_at=is.null&order=paket_id.asc,id_siswa.asc&limit=300', accessToken),
    queryInsforgeRecords<{ id_siswa: string; nama: string; kelas: string }>('students?select=id_siswa,nama,kelas', accessToken),
    queryInsforgeRecords<{ paket_id: string; nama_paket: string }>('question_packages?select=paket_id,nama_paket&archived_at=is.null', accessToken),
  ]);
  const stMap = new Map(stRows.map((s) => [s.id_siswa, s]));
  const pkMap = new Map(pkgRows.map((p) => [p.paket_id, p.nama_paket]));
  return rows.map((r) => {
    const st = stMap.get(r.id_siswa);
    return {
      ...r,
      student_nama: st?.nama || r.id_siswa,
      student_kelas: st?.kelas || '-',
      package_name: pkMap.get(r.paket_id) || r.paket_id,
    };
  });
}

export async function bulkAssignPracticeByClass(
  accessToken: string,
  input: { kelas: string; paket_id: string }
): Promise<{ insertedCount: number; skippedCount: number }> {
  const [pkgRows, classStudents, existingRows] = await Promise.all([
    queryInsforgeRecords<{ paket_id: string; status: string; mode_default: string }>(
      `question_packages?select=paket_id,status,mode_default&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    queryInsforgeRecords<{ id_siswa: string }>(
      `students?select=id_siswa&kelas=eq.${encodeURIComponent(input.kelas)}&status=eq.AKTIF`,
      accessToken
    ),
    queryInsforgeRecords<{ id_siswa: string }>(
      `practice_package_assignments?select=id_siswa&paket_id=eq.${encodeURIComponent(input.paket_id)}&archived_at=is.null`,
      accessToken
    ),
  ]);

  const pkg = pkgRows[0];
  if (!pkg || pkg.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 400,
      code: 'PACKAGE_NOT_ACTIVE',
      userMessage: 'Hanya paket soal berstatus AKTIF yang dapat ditugaskan untuk latihan siswa.',
      recoveryHint: 'Pilih paket latihan aktif.',
      isAuthExpired: false,
    });
  }

  const existingSet = new Set(existingRows.map((r) => r.id_siswa));
  const toAdd = classStudents.filter((s) => !existingSet.has(s.id_siswa));
  if (toAdd.length === 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'NO_NEW_PRACTICE_STUDENTS',
      userMessage: `Semua siswa aktif di kelas "${input.kelas}" sudah memiliki penugasan paket ini.`,
      recoveryHint: 'Pilih kelas atau paket lain.',
      isAuthExpired: false,
    });
  }

  const stamp = Date.now().toString(36).toUpperCase();
  const payload = toAdd.map((st, idx) => ({
    id_penugasan: `PKL-${input.paket_id.replace(/[^A-Za-z0-9_-]/g, '')}-${stamp}-${String(idx + 1).padStart(3, '0')}`,
    id_siswa: st.id_siswa,
    paket_id: input.paket_id,
    status: 'AKTIF',
  }));

  await mutateInsforgeRecords('practice_package_assignments', 'POST', accessToken, payload);
  return { insertedCount: payload.length, skippedCount: classStudents.length - toAdd.length };
}

export async function togglePracticeAssignmentStatus(
  accessToken: string,
  idPenugasan: string,
  status: 'AKTIF' | 'NONAKTIF'
): Promise<void> {
  await mutateInsforgeRecords(
    `practice_package_assignments?id_penugasan=eq.${encodeURIComponent(idPenugasan)}`,
    'PATCH',
    accessToken,
    { status }
  );
}

// ============================================================================
// 7. Question Package Metadata Administration
// ============================================================================

function chunkArray<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

export async function listAdminPackages(
  accessToken: string,
  params: {
    search?: string;
    mapel?: string;
    status?: 'ALL' | 'AKTIF' | 'DRAFT' | 'NONAKTIF';
    teacherMode?: boolean;
    periodId?: string;
  } = {}
): Promise<AdminQuestionPackageRecord[]> {
  const filters = [
    'select=id,paket_id,nama_paket,mapel,deskripsi,durasi_menit,mode_default,show_score_after_submit,allow_practice_review,status,period_id,grade,academic_year,semester,exam_type,package_variant',
    'archived_at=is.null',
    'order=paket_id.asc',
  ];
  if (params.periodId !== undefined) filters.push(`period_id=eq.${encodeURIComponent(params.periodId)}`);
  if (params.status && params.status !== 'ALL') {
    filters.push(`status=eq.${encodeURIComponent(params.status)}`);
  }
  if (params.mapel && params.mapel !== 'ALL') {
    filters.push(`mapel=eq.${encodeURIComponent(params.mapel)}`);
  }
  const cleanSearch = sanitizePostgrestSearchTerm(params.search ?? '');
  if (cleanSearch) {
    const q = encodeURIComponent(`*${cleanSearch}*`);
    filters.push(`or=(paket_id.ilike.${q},nama_paket.ilike.${q},mapel.ilike.${q})`);
  }

  const [currentPeriod, packagesRaw] = await Promise.all([
    params.periodId === undefined ? fetchCurrentExamPeriod(accessToken) : Promise.resolve(null),
    fetchAllInsforgeRecords<{
      id: string;
      paket_id: string;
      nama_paket: string;
      mapel: string;
      deskripsi: string;
      durasi_menit: number;
      mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
      show_score_after_submit: boolean;
      allow_practice_review?: boolean;
      status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
      period_id?: string | null;
      grade?: string | null;
      academic_year?: string | null;
      semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
      exam_type?: string | null;
      package_variant?: string | null;
    }>(`question_packages?${filters.join('&')}`, accessToken, 200),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const packages = params.periodId === undefined
    ? filterRowsByCurrentPeriod(packagesRaw, activePeriodId, 'ACTIVE_ONLY')
    : packagesRaw.filter((row) => row.period_id === params.periodId);

  const activeQ = new Map<string, number>();
  const totalQ = new Map<string, number>();
  const activeAtt = new Map<string, number>();
  const totalAtt = new Map<string, number>();

  if (packages.length > 0) {
    const paketIdBatches = chunkArray(packages.map((p) => p.paket_id), 200);
    for (const batch of paketIdBatches) {
      const [questionCounts, attemptSummaries] = await Promise.all([
        callInsforgeRpc<
          Array<{ paket_id: string; active_question_count: number; total_question_count: number }>
        >('rpc_list_package_question_counts', accessToken, {
          p_paket_ids: batch,
        }),
        callInsforgeRpc<
          Array<{ paket_id: string; active_attempt_count: number; total_attempt_count: number }>
        >('rpc_package_attempt_summary', accessToken, {
          p_paket_ids: batch,
        }),
      ]);

      for (const c of Array.isArray(questionCounts) ? questionCounts : []) {
        activeQ.set(c.paket_id, Number(c.active_question_count) || 0);
        totalQ.set(c.paket_id, Number(c.total_question_count) || 0);
      }
      for (const s of Array.isArray(attemptSummaries) ? attemptSummaries : []) {
        activeAtt.set(s.paket_id, Number(s.active_attempt_count) || 0);
        totalAtt.set(s.paket_id, Number(s.total_attempt_count) || 0);
      }
    }
  }

  return packages.map((pkg) => ({
    ...pkg,
    active_question_count: activeQ.get(pkg.paket_id) ?? 0,
    total_question_count: totalQ.get(pkg.paket_id) ?? 0,
    active_attempt_count: activeAtt.get(pkg.paket_id) ?? 0,
    total_attempt_count: totalAtt.get(pkg.paket_id) ?? 0,
  }));
}

export async function listAdminPackagesPaginated(
  accessToken: string,
  params: {
    page?: number;
    pageSize?: number;
    search?: string;
    mapel?: string;
    grade?: 'ALL' | 'X' | 'XI' | 'XII' | 'UMUM';
    status?: 'ALL' | 'AKTIF' | 'DRAFT' | 'NONAKTIF';
    periodScope?: 'ACTIVE_ONLY' | 'ALL';
    sortBy?: 'paket_id' | 'nama_paket' | 'mapel' | 'grade' | 'status' | 'durasi_menit' | 'updated_at';
    sortDir?: 'asc' | 'desc';
    teacherMode?: boolean;
  } = {}
): Promise<AdminPackagesPaginatedResult> {
  const page = Math.max(1, Math.trunc(params.page ?? 1));
  const pageSize = Math.min(200, Math.max(1, Math.trunc(params.pageSize ?? 25)));
  const qs = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    search: (params.search ?? '').trim(),
    mapel: params.mapel ?? 'ALL',
    grade: params.grade ?? 'ALL',
    status: params.status ?? 'ALL',
    periodScope: params.periodScope ?? 'ACTIVE_ONLY',
    sortBy: params.sortBy ?? 'paket_id',
    sortDir: params.sortDir ?? 'asc',
  });

  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/admin/catalog/packages?${qs.toString()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
    })
  );

  if (res.ok) {
    const rawBody = (await res.json().catch(() => null)) as unknown;
    const candidate = rawBody as Partial<AdminPackagesPaginatedResult> | null;
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Array.isArray(candidate.rows) &&
      candidate.facets &&
      Array.isArray(candidate.facets.distinctMapel)
    ) {
      return candidate as AdminPackagesPaginatedResult;
    }
    // Legacy test stubs sometimes answer unknown routes with HTTP 200 []; fall through to REST compatibility.
  } else if (res.status !== 404) {
    const errBody = (await res.json().catch(() => null)) as unknown;
    throwApiErrorFromResponse(res, errBody, refreshOutcome);
  }

  // Fallback ONLY on 404 when running against legacy REST-only unit mocks (never hides 401/403).
  const allPackages = await listAdminPackages(accessToken, {
    search: params.search,
    mapel: params.mapel,
    status: 'ALL',
    teacherMode: params.teacherMode,
  });
  const distinctMapel = Array.from(new Set(allPackages.map((p) => p.mapel))).sort((a, b) =>
    a.localeCompare(b, 'id')
  );
  const gradeCounts = {
    X: allPackages.filter((p) => p.grade === 'X').length,
    XI: allPackages.filter((p) => p.grade === 'XI').length,
    XII: allPackages.filter((p) => p.grade === 'XII').length,
    UMUM: allPackages.filter((p) => !p.grade || p.grade === 'UMUM').length,
  };
  const gradeFilter = params.grade ?? 'ALL';
  const gradeScoped =
    gradeFilter === 'ALL'
      ? allPackages
      : gradeFilter === 'UMUM'
        ? allPackages.filter((p) => !p.grade || p.grade === 'UMUM')
        : allPackages.filter((p) => p.grade === gradeFilter);
  const statusCounts = {
    ALL: gradeScoped.length,
    AKTIF: gradeScoped.filter((p) => p.status === 'AKTIF').length,
    DRAFT: gradeScoped.filter((p) => p.status === 'DRAFT').length,
    NONAKTIF: gradeScoped.filter((p) => p.status === 'NONAKTIF').length,
  };
  const statusFilter = params.status ?? 'ALL';
  const finalList =
    statusFilter === 'ALL' ? gradeScoped : gradeScoped.filter((p) => p.status === statusFilter);
  const totalCount = finalList.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const offset = (page - 1) * pageSize;

  return {
    rows: finalList.slice(offset, offset + pageSize),
    totalCount,
    page,
    pageSize,
    totalPages,
    activePeriodId: null,
    facets: {
      totalForGradeTabs: allPackages.length,
      gradeCounts,
      statusCounts,
      distinctMapel,
    },
  };
}

export async function saveAdminPackageMetadata(
  accessToken: string,
  mode: 'create' | 'edit',
  input: {
    paket_id: string;
    nama_paket: string;
    mapel: string;
    deskripsi: string;
    durasi_menit: number;
    mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
    show_score_after_submit: boolean;
    allow_practice_review?: boolean;
    status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
    grade?: string | null;
    academic_year?: string | null;
    semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
    exam_type?: string | null;
    package_variant?: string | null;
    period_id?: string;
  },
  options: { teacherMode?: boolean; ownerStaffId?: string } = {}
): Promise<void> {
  const paketId = input.paket_id.trim();
  const namaPaket = input.nama_paket.trim();
  const mapel = input.mapel.trim();
  const durasi = Number(input.durasi_menit);

  if (!paketId || !namaPaket || !mapel) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Kode Paket, Nama Paket, dan Mata Pelajaran wajib diisi.',
      recoveryHint: 'Lengkapi metadata paket sebelum menyimpan.',
      isAuthExpired: false,
    });
  }
  if (!Number.isFinite(durasi) || durasi < 1 || durasi > 600) {
    throw new InsforgeApiError({
      status: 400,
      code: 'INVALID_DURATION',
      userMessage: 'Durasi paket harus antara 1 sampai 600 menit.',
      recoveryHint: 'Masukkan durasi pengerjaan dalam menit.',
      isAuthExpired: false,
    });
  }

  const [qRows, activeAttemptCount] = await Promise.all([
    queryInsforgeRecords<{ status: string }>(
      `questions?select=status&paket_id=eq.${encodeURIComponent(paketId)}&status=eq.AKTIF&archived_at=is.null`,
      accessToken
    ),
    options.teacherMode
      ? callInsforgeRpc<Array<{ paket_id: string; active_attempt_count: number }>>(
          'rpc_package_attempt_summary',
          accessToken,
          { p_paket_ids: [paketId] }
        ).then((rows) =>
          Array.isArray(rows) && rows[0] ? Number(rows[0].active_attempt_count) || 0 : 0
        )
      : queryInsforgeRecords<{ id: string }>(
          `exam_attempts?select=id&paket_id=eq.${encodeURIComponent(paketId)}&status=eq.IN_PROGRESS&limit=1`,
          accessToken
        ).then((rows) => rows.length),
  ]);

  if (input.status === 'AKTIF' && qRows.length === 0) {
    throw new InsforgeApiError({
      status: 400,
      code: 'EMPTY_PACKAGE_CANNOT_ACTIVATE',
      userMessage: `Paket "${paketId}" belum memiliki butir soal aktif (0 soal).`,
      recoveryHint:
        'Pertahankan status DRAFT hingga butir soal diisi melalui impor atau editor Bank Soal (paket kosong tidak dapat diaktifkan).',
      isAuthExpired: false,
    });
  }

  if (mode === 'edit' && activeAttemptCount > 0 && input.status !== 'AKTIF') {
    throw new InsforgeApiError({
      status: 409,
      code: 'PACKAGE_IN_USE',
      userMessage: `Paket "${paketId}" sedang dikerjakan oleh peserta ujian (IN_PROGRESS).`,
      recoveryHint: 'Tunggu ujian aktif berakhir sebelum menonaktifkan atau mengubah status ke DRAFT.',
      isAuthExpired: false,
    });
  }

  const optionalMetaPayload = {
    ...(input.allow_practice_review !== undefined
      ? { allow_practice_review: Boolean(input.allow_practice_review) }
      : {}),
    ...(input.grade !== undefined ? { grade: input.grade } : {}),
    ...(input.academic_year !== undefined ? { academic_year: input.academic_year } : {}),
    ...(input.semester !== undefined ? { semester: input.semester } : {}),
    ...(input.exam_type !== undefined ? { exam_type: input.exam_type } : {}),
    ...(input.package_variant !== undefined ? { package_variant: input.package_variant } : {}),
  };

  if (mode === 'create') {
    await mutateInsforgeRecords('question_packages', 'POST', accessToken, [
      {
        paket_id: paketId,
        nama_paket: namaPaket,
        mapel,
        deskripsi: input.deskripsi.trim(),
        durasi_menit: Math.floor(durasi),
        mode_default: input.mode_default,
        show_score_after_submit: input.show_score_after_submit,
        status: input.status,
        ...(input.period_id !== undefined ? { period_id: input.period_id } : {}),
        ...optionalMetaPayload,
        ...(options.ownerStaffId ? { owner_staff_id: options.ownerStaffId } : {}),
      },
    ]);
    return;
  }

  await mutateInsforgeRecords(
    `question_packages?paket_id=eq.${encodeURIComponent(paketId)}` +
      (input.period_id === undefined ? '' : `&period_id=eq.${encodeURIComponent(input.period_id)}`),
    'PATCH',
    accessToken,
    {
      nama_paket: namaPaket,
      mapel,
      deskripsi: input.deskripsi.trim(),
      durasi_menit: Math.floor(durasi),
      mode_default: input.mode_default,
      show_score_after_submit: input.show_score_after_submit,
      status: input.status,
      ...optionalMetaPayload,
    }
  );
}

// ============================================================================
// 8. School Settings Administration (Whitelisted Educational Config Only)
// ============================================================================

export async function fetchAdminSchoolSettings(
  accessToken: string
): Promise<AdminSchoolSettingRecord[]> {
  const rows = await queryInsforgeRecords<AdminSchoolSettingRecord>(
    'school_settings?select=key,value,description,updated_at&order=key.asc',
    accessToken
  );
  return rows.filter((row) => !isProtectedSchoolSettingKey(row.key));
}

export async function saveAdminSchoolSettings(
  accessToken: string,
  entries: Array<{ key: string; value: string; description?: string; expectedUpdatedAt?: string | null }>,
  options?: { expectedUpdatedAt?: string | null }
): Promise<AdminSchoolSettingRecord[]> {
  for (const item of entries) {
    if (isProtectedSchoolSettingKey(item.key)) {
      throw new InsforgeApiError({
        status: 403,
        code: 'PROTECTED_SETTING_KEY',
        userMessage: `Kunci pengaturan "${item.key}" adalah parameter keamanan internal dan tidak dapat diubah lewat formulir sekolah.`,
        recoveryHint: 'Hanya pengaturan identitas dan operasional sekolah yang dapat disimpan.',
        isAuthExpired: false,
      });
    }
  }

  const sanitized = entries.map((item) => ({
    key: item.key.trim().toLowerCase(),
    value: item.value.trim(),
    description: item.description ?? 'Konfigurasi identitas sekolah KUSUMA ASSESSMENT',
    expectedUpdatedAt: item.expectedUpdatedAt ?? options?.expectedUpdatedAt ?? null,
  }));

  const schoolName = sanitized.find((s) => s.key === 'nama_sekolah')?.value ?? '';
  const academicYear = sanitized.find((s) => s.key === 'tahun')?.value ?? '';
  if (!schoolName || !academicYear) {
    throw new InsforgeApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Nama Sekolah dan Tahun Pelajaran wajib diisi.',
      recoveryHint: 'Lengkapi kolom identitas utama sekolah sebelum menyimpan.',
      isAuthExpired: false,
    });
  }

  if (options?.expectedUpdatedAt) {
    const out: AdminSchoolSettingRecord[] = [];
    for (const row of sanitized) {
      const patched = await mutateInsforgeRecords<AdminSchoolSettingRecord>(
        `school_settings?key=eq.${encodeURIComponent(row.key)}`,
        'PATCH',
        accessToken,
        { value: row.value, description: row.description },
        { expectedUpdatedAt: row.expectedUpdatedAt }
      );
      if (patched.length > 0) {
        out.push(...patched);
      } else {
        const upserted = await mutateInsforgeRecords<AdminSchoolSettingRecord>(
          'school_settings?on_conflict=key',
          'POST',
          accessToken,
          [{ key: row.key, value: row.value, description: row.description }],
          { prefer: 'resolution=merge-duplicates,return=representation' }
        );
        out.push(...upserted);
      }
    }
    return out;
  }

  return mutateInsforgeRecords<AdminSchoolSettingRecord>(
    'school_settings?on_conflict=key',
    'POST',
    accessToken,
    sanitized.map(({ key, value, description }) => ({ key, value, description })),
    { prefer: 'resolution=merge-duplicates,return=representation' }
  );
}

// ============================================================================
// 9. Live Question Bank Authoring & Smart Import Batch Writes (Phase 5B2A)
// ============================================================================

const QUESTION_BANK_SAFE_SELECT =
  'id,package_id,paket_id,id_soal,urutan,jenis_soal,pertanyaan_html,opsi_a,opsi_b,opsi_c,opsi_d,opsi_e,media_keys,poin,status,created_at,updated_at';

function assertPackageNotActiveInExam(activeAttemptCount: number, paketId: string): void {
  if (activeAttemptCount > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'PACKAGE_IN_USE',
      userMessage: `Paket soal "${paketId}" sedang dikerjakan oleh ${activeAttemptCount} peserta ujian (IN_PROGRESS).`,
      recoveryHint:
        'Pengubahan, penambahan, penghapusan, atau impor soal ke paket yang sedang aktif ujian diblokir demi menjaga keutuhan skor peserta.',
      isAuthExpired: false,
    });
  }
}

export async function listAdminQuestions(
  accessToken: string,
  paketId: string,
  _options: { teacherMode?: boolean } = {}
): Promise<AdminQuestionPackageListPayload> {
  void _options;
  const cleanPaket = paketId.trim();
  const [packageRows, rpcRows, summaryRows] = await Promise.all([
    queryInsforgeRecords<{
      id: string;
      paket_id: string;
      nama_paket: string;
      mapel: string;
      deskripsi: string;
      durasi_menit: number;
      mode_default: 'OFFICIAL' | 'PRACTICE' | 'BOTH';
      show_score_after_submit: boolean;
      allow_practice_review?: boolean;
      status: 'AKTIF' | 'NONAKTIF' | 'DRAFT';
      period_id?: string | null;
      grade?: string | null;
      academic_year?: string | null;
      semester?: 'GANJIL' | 'GENAP' | 'LAINNYA' | null;
      exam_type?: string | null;
      package_variant?: string | null;
    }>(
      `question_packages?select=id,paket_id,nama_paket,mapel,deskripsi,durasi_menit,mode_default,show_score_after_submit,allow_practice_review,status,period_id,grade,academic_year,semester,exam_type,package_variant&paket_id=eq.${encodeURIComponent(cleanPaket)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    callInsforgeRpc<AdminQuestionRecord[]>('rpc_admin_list_questions', accessToken, {
      p_paket_id: cleanPaket,
    }),
    callInsforgeRpc<
      Array<{ paket_id: string; active_attempt_count: number; total_attempt_count: number }>
    >('rpc_package_attempt_summary', accessToken, { p_paket_ids: [cleanPaket] }),
  ]);

  const rawArray = Array.isArray(rpcRows) ? rpcRows : [];
  const questions: AdminQuestionRecord[] = rawArray
    .map((q) => ({
      ...q,
      poin: Number(q.poin) || 1,
      media_keys: Array.isArray(q.media_keys) ? q.media_keys : [],
    }))
    .sort((a, b) => a.urutan - b.urutan || a.id_soal.localeCompare(b.id_soal, 'id'));

  const attemptSummary = Array.isArray(summaryRows)
    ? summaryRows.find((s) => s.paket_id === cleanPaket) ?? summaryRows[0]
    : undefined;
  const activeAttemptCount = attemptSummary ? Number(attemptSummary.active_attempt_count) || 0 : 0;
  const totalAttemptCount = attemptSummary ? Number(attemptSummary.total_attempt_count) || 0 : 0;
  const rawMeta = Array.isArray(packageRows) ? packageRows[0] : undefined;
  const packageMeta: AdminQuestionPackageRecord | null = rawMeta
    ? {
        ...rawMeta,
        active_question_count: questions.filter((q) => q.status === 'AKTIF').length,
        total_question_count: questions.length,
        active_attempt_count: activeAttemptCount,
        total_attempt_count: totalAttemptCount,
      }
    : null;

  return {
    packageMeta,
    questions,
    activeAttemptCount,
  };
}

export async function listAdminQuestionsPaginated(
  accessToken: string,
  paketId: string,
  params: {
    page?: number;
    pageSize?: number;
    search?: string;
    jenisSoal?: 'ALL' | QuestionType;
    status?: 'ALL' | 'AKTIF' | 'NONAKTIF';
    sortBy?: 'urutan' | 'id_soal' | 'jenis_soal' | 'status' | 'poin';
    sortDir?: 'asc' | 'desc';
    teacherMode?: boolean;
  } = {}
): Promise<AdminQuestionsPaginatedResult> {
  const cleanPaket = paketId.trim();
  const page = Math.max(1, Math.trunc(params.page ?? 1));
  const pageSize = Math.min(200, Math.max(1, Math.trunc(params.pageSize ?? 25)));
  const qs = new URLSearchParams({
    paketId: cleanPaket,
    page: String(page),
    pageSize: String(pageSize),
    search: (params.search ?? '').trim(),
    jenisSoal: params.jenisSoal ?? 'ALL',
    status: params.status ?? 'ALL',
    sortBy: params.sortBy ?? 'urutan',
    sortDir: params.sortDir ?? 'asc',
  });

  const { res, refreshOutcome } = await fetchWithSingleFlightAuthRetry(accessToken, (bearer) =>
    fetch(`${INSFORGE_PUBLIC_CONFIG.baseUrl}/api/admin/catalog/questions?${qs.toString()}`, {
      method: 'GET',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${bearer}`,
      },
    })
  );

  if (res.ok) {
    const rawBody = (await res.json().catch(() => null)) as unknown;
    const candidate = rawBody as Partial<AdminQuestionsPaginatedResult> | null;
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Array.isArray(candidate.rows) &&
      candidate.summary &&
      typeof candidate.summary.totalInPackage === 'number'
    ) {
      return {
        ...(candidate as AdminQuestionsPaginatedResult),
        rows: candidate.rows.map((q) => ({
          ...q,
          poin: Number(q.poin) || 1,
          media_keys: Array.isArray(q.media_keys) ? q.media_keys : [],
        })),
      };
    }
    // Legacy test stubs sometimes answer unknown routes with HTTP 200 []; fall through to RPC compatibility.
  } else if (res.status !== 404) {
    const errBody = (await res.json().catch(() => null)) as unknown;
    throwApiErrorFromResponse(res, errBody, refreshOutcome);
  }

  // Fallback ONLY on 404 for legacy RPC-only test stubs (never suppresses 401/403).
  const full = await listAdminQuestions(accessToken, cleanPaket, { teacherMode: params.teacherMode });
  const jenisFilter = params.jenisSoal ?? 'ALL';
  const statusFilter = params.status ?? 'ALL';
  const qNeedle = (params.search ?? '').trim().toLowerCase();
  const filtered = full.questions.filter((item) => {
    if (jenisFilter !== 'ALL' && item.jenis_soal !== jenisFilter) return false;
    if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
    if (!qNeedle) return true;
    const plain = item.pertanyaan_html.replace(/<[^>]+>/g, ' ').toLowerCase();
    return (
      item.id_soal.toLowerCase().includes(qNeedle) ||
      item.kunci_jawaban.toLowerCase().includes(qNeedle) ||
      plain.includes(qNeedle)
    );
  });
  const totalCount = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const offset = (page - 1) * pageSize;
  const activeQuestionCount = full.questions.filter((q) => q.status === 'AKTIF').length;

  return {
    packageMeta: full.packageMeta,
    rows: filtered.slice(offset, offset + pageSize),
    totalCount,
    page,
    pageSize,
    totalPages,
    activeAttemptCount: full.activeAttemptCount,
    summary: {
      totalInPackage: full.questions.length,
      activeQuestionCount,
      inactiveQuestionCount: full.questions.length - activeQuestionCount,
      maxUrutan: full.questions.reduce((m, item) => Math.max(m, item.urutan), 0),
    },
  };
}

async function uploadAndResolveQuestionMedia(
  accessToken: string,
  paketId: string,
  input: AdminQuestionUpsertInput,
  batchDedupeCache: Map<string, import('./examMedia').ExamMediaVariantDescriptor>
): Promise<{
  resolvedInput: AdminQuestionUpsertInput;
  mediaKeys: string[];
}> {
  const {
    extractMediaKeysFromHtmlString,
    uploadQuestionMediaVariants,
    ExamMediaError,
  } = await import('./examMedia');
  const { buildSafeAuthorizedMediaImgTag } = await import('./questionSanitizer');

  const assetsById = new Map((input.pendingMediaAssets ?? []).map((a) => [a.id, a]));
  let stem = input.pertanyaan_html ?? '';
  let optA = input.opsi_a ?? '';
  let optB = input.opsi_b ?? '';
  let optC = input.opsi_c ?? '';
  let optD = input.opsi_d ?? '';
  let optE = input.opsi_e ?? '';

  const fields = [stem, optA, optB, optC, optD, optE];
  const pendingIds = new Set<string>();
  const pendingRegex = /data-mas-import-media-id=["']([A-Za-z0-9_-]+)["']/gi;
  for (const fieldHtml of fields) {
    let m: RegExpExecArray | null;
    while ((m = pendingRegex.exec(fieldHtml)) !== null) {
      pendingIds.add(m[1]!);
    }
  }

  const resolvedDescriptorById = new Map<
    string,
    { desc: import('./examMedia').ExamMediaVariantDescriptor; role: string; altText: string }
  >();

  for (const importId of pendingIds) {
    const asset = assetsById.get(importId);
    if (!asset) {
      throw new InsforgeApiError({
        status: 400,
        code: 'MISSING_IMPORT_MEDIA_BINARY',
        userMessage: `Media gambar (${importId}) pada soal "${input.id_soal}" tidak ditemukan atau rusak.`,
        recoveryHint: 'Muat ulang file DOCX di menu Smart Import atau unggah ulang gambar terkait.',
        isAuthExpired: false,
      });
    }
    try {
      const desc = await uploadQuestionMediaVariants({
        accessToken,
        paketId,
        idSoal: input.id_soal,
        slug: `${asset.placement}-${asset.id}`,
        rawBytes: asset.bytes,
        declaredMime: asset.mimeType,
        batchDedupeCache,
        ...(asset.exceptionalReason ? { exceptionalReason: asset.exceptionalReason } : {}),
      });
      resolvedDescriptorById.set(importId, {
        desc,
        role: asset.placement,
        altText: asset.altText || 'Ilustrasi soal ujian',
      });
    } catch (err) {
      if (err instanceof ExamMediaError && err.code === 'MEDIA_STORAGE_DISABLED') {
        throw new InsforgeApiError({
          status: 503,
          code: 'MEDIA_STORAGE_DISABLED_503',
          userMessage:
            'Penyimpanan media privat ujian (exam-media) belum diaktifkan pada server produksi.',
          recoveryHint:
            'Hubungi Developer/Administrator untuk mengaktifkan flag exam-media Storage sebelum mengimpor soal bergambar.',
          isAuthExpired: false,
        });
      }
      if (err instanceof ExamMediaError && (err.code === 'EXCEPTIONAL_REASON_REQUIRED' || err.code === 'MEDIA_TOO_LARGE_FOR_BUDGET')) {
        throw new InsforgeApiError({
          status: 413,
          code: err.code,
          userMessage: `Gambar "${asset.fileName}" pada soal "${input.id_soal}": ${err.message}`,
          recoveryHint:
            'Batas biasa 300 KiB (307.200 byte). Gambar detail dapat diajukan sebagai media pengecualian beralasan (maks. 500 KiB = 512.000 byte) di ruang perbaikan impor.',
          isAuthExpired: false,
        });
      }
      throw new InsforgeApiError({
        status: err instanceof ExamMediaError ? err.status : 500,
        code: 'MEDIA_UPLOAD_FAILED',
        userMessage: `Gagal mengunggah gambar "${asset.fileName}" pada soal "${input.id_soal}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        recoveryHint: 'Periksa koneksi lalu ulangi; gambar PNG/JPEG/WebP dikompres otomatis ke maks. 300 KiB (pengecualian beralasan maks. 500 KiB).',
        isAuthExpired: err instanceof ExamMediaError && err.status === 401,
      });
    }
  }

  const replacePlaceholders = (html: string): string =>
    html.replace(/<img\b[^>]*data-mas-import-media-id=["']([A-Za-z0-9_-]+)["'][^>]*>/gi, (full, id: string) => {
      const info = resolvedDescriptorById.get(id);
      if (!info) return full;
      return buildSafeAuthorizedMediaImgTag({
        primaryKey: info.desc.primaryKey,
        thumbKey: info.desc.thumbKey,
        mobileKey: info.desc.mobileKey,
        fullKey: info.desc.fullKey,
        width: info.desc.width,
        height: info.desc.height,
        role: info.role,
        alt: info.altText,
      });
    });

  if (resolvedDescriptorById.size > 0) {
    stem = replacePlaceholders(stem);
    optA = replacePlaceholders(optA);
    optB = replacePlaceholders(optB);
    optC = replacePlaceholders(optC);
    optD = replacePlaceholders(optD);
    optE = replacePlaceholders(optE);
  }

  const collectedKeys = new Set<string>(input.media_keys ?? []);
  for (const fieldHtml of [stem, optA, optB, optC, optD, optE]) {
    for (const k of extractMediaKeysFromHtmlString(fieldHtml)) {
      collectedKeys.add(k);
    }
  }
  for (const entry of resolvedDescriptorById.values()) {
    for (const k of entry.desc.allKeys) {
      collectedKeys.add(k);
    }
  }

  return {
    resolvedInput: {
      ...input,
      pertanyaan_html: stem,
      opsi_a: optA,
      opsi_b: optB,
      opsi_c: optC,
      opsi_d: optD,
      opsi_e: optE,
    },
    mediaKeys: Array.from(collectedKeys),
  };
}

function sanitizeAndPrepareQuestionRow(
  packageUuid: string,
  paketId: string,
  input: AdminQuestionUpsertInput,
  resolvedMediaKeys: string[] = []
): {
  package_id: string;
  paket_id: string;
  id_soal: string;
  urutan: number;
  jenis_soal: QuestionType;
  pertanyaan_html: string;
  opsi_a: string;
  opsi_b: string;
  opsi_c: string;
  opsi_d: string;
  opsi_e: string;
  kunci_jawaban: string;
  media_keys: string[];
  poin: number;
  status: 'AKTIF' | 'NONAKTIF';
  pembahasan?: string;
} {
  const stem = sanitizeQuestionHtml(input.pertanyaan_html, { allowPendingImportMedia: false });
  const optA = sanitizeOptionText(input.opsi_a, { allowPendingImportMedia: false });
  const optB = sanitizeOptionText(input.opsi_b, { allowPendingImportMedia: false });
  const optC = sanitizeOptionText(input.opsi_c, { allowPendingImportMedia: false });
  const optD = sanitizeOptionText(input.opsi_d, { allowPendingImportMedia: false });
  const optE = sanitizeOptionText(input.opsi_e, { allowPendingImportMedia: false });

  const totalMedia =
    stem.detectedMedia.length +
    optA.detectedMedia.length +
    optB.detectedMedia.length +
    optC.detectedMedia.length +
    optD.detectedMedia.length +
    optE.detectedMedia.length;

  if (totalMedia > 0) {
    throw new InsforgeApiError({
      status: 400,
      code: 'MEDIA_STORAGE_DISABLED_503',
      userMessage: `Ditemukan ${totalMedia} gambar/media tidak valid atau belum terunggah ke penyimpanan privat ujian.`,
      recoveryHint:
        'Unggah gambar berformat PNG/JPEG/WebP melalui menu unggah atau template DOCX resmi; SVG dan base64 inline ditolak.',
      isAuthExpired: false,
    });
  }

  const normalizedKey = normalizeAnswerKeyClient(input.jenis_soal, input.kunci_jawaban);
  const issues = validateQuestionDraft({
    id_soal: input.id_soal,
    urutan: input.urutan,
    jenis_soal: input.jenis_soal,
    pertanyaan_html: stem.html,
    opsi_a: optA.text,
    opsi_b: optB.text,
    opsi_c: optC.text,
    opsi_d: optD.text,
    opsi_e: optE.text,
    kunci_jawaban: normalizedKey,
    poin: input.poin,
    status: input.status,
  });

  if (issues.length > 0) {
    throw new InsforgeApiError({
      status: 400,
      code: 'QUESTION_VALIDATION_ERROR',
      userMessage: issues[0]!.message,
      recoveryHint: issues.map((i) => i.message).join(' '),
      isAuthExpired: false,
    });
  }

  const mergedKeys = new Set<string>(resolvedMediaKeys);
  const attrKeyRegex = /data-mas-media-(?:key|thumb|mobile|full)=["'](packages\/[^"']+)["']/gi;
  for (const fieldHtml of [stem.html, optA.text, optB.text, optC.text, optD.text, optE.text]) {
    let m: RegExpExecArray | null;
    while ((m = attrKeyRegex.exec(fieldHtml)) !== null) {
      mergedKeys.add(m[1]!);
    }
  }

  return {
    package_id: packageUuid,
    paket_id: paketId,
    id_soal: input.id_soal.trim(),
    urutan: Math.max(1, Math.floor(Number(input.urutan) || 1)),
    jenis_soal: input.jenis_soal,
    pertanyaan_html: stem.html,
    opsi_a: optA.text,
    opsi_b: optB.text,
    opsi_c: optC.text,
    opsi_d: optD.text,
    opsi_e: optE.text,
    kunci_jawaban: normalizedKey,
    media_keys: Array.from(mergedKeys),
    poin: Number(Number(input.poin).toFixed(2)),
    status: input.status,
    ...(input.pembahasan !== undefined
      ? { pembahasan: String(input.pembahasan ?? '').replace(/\r\n/g, '\n').trim().slice(0, 8000) }
      : {}),
  };
}

async function fetchEditablePackageContext(
  accessToken: string,
  paketId: string,
  options: { teacherMode?: boolean } = {}
): Promise<{ packageUuid: string; packageStatus: 'AKTIF' | 'NONAKTIF' | 'DRAFT' }> {
  const cleanPaket = paketId.trim();
  const [pkgRows, activeAttemptCount] = await Promise.all([
    queryInsforgeRecords<{ id: string; paket_id: string; status: 'AKTIF' | 'NONAKTIF' | 'DRAFT' }>(
      `question_packages?select=id,paket_id,status&paket_id=eq.${encodeURIComponent(cleanPaket)}&archived_at=is.null&limit=1`,
      accessToken
    ),
    options.teacherMode
      ? callInsforgeRpc<Array<{ paket_id: string; active_attempt_count: number }>>(
          'rpc_package_attempt_summary',
          accessToken,
          { p_paket_ids: [cleanPaket] }
        ).then((rows) =>
          Array.isArray(rows) && rows[0] ? Number(rows[0].active_attempt_count) || 0 : 0
        )
      : queryInsforgeRecords<{ id: string }>(
          `exam_attempts?select=id&paket_id=eq.${encodeURIComponent(cleanPaket)}&status=eq.IN_PROGRESS&limit=1`,
          accessToken
        ).then((rows) => rows.length),
  ]);

  const pkg = pkgRows[0];
  if (!pkg) {
    throw new InsforgeApiError({
      status: 404,
      code: 'PACKAGE_NOT_FOUND',
      userMessage: `Paket soal "${cleanPaket}" tidak ditemukan.`,
      recoveryHint: 'Muat ulang halaman Materi & Bank Soal.',
      isAuthExpired: false,
    });
  }

  assertPackageNotActiveInExam(activeAttemptCount, cleanPaket);
  return { packageUuid: pkg.id, packageStatus: pkg.status };
}

export async function createAdminQuestion(
  accessToken: string,
  paketId: string,
  input: AdminQuestionUpsertInput,
  options: { teacherMode?: boolean } = {}
): Promise<void> {
  const { packageUuid } = await fetchEditablePackageContext(accessToken, paketId, options);
  const cleanPaket = paketId.trim();
  const batchDedupeCache = new Map<string, import('./examMedia').ExamMediaVariantDescriptor>();
  const { resolvedInput, mediaKeys } = await uploadAndResolveQuestionMedia(
    accessToken,
    cleanPaket,
    input,
    batchDedupeCache
  );
  const row = sanitizeAndPrepareQuestionRow(packageUuid, cleanPaket, resolvedInput, mediaKeys);

  const dup = await queryInsforgeRecords<{ id_soal: string }>(
    `questions?select=id_soal&paket_id=eq.${encodeURIComponent(row.paket_id)}&id_soal=eq.${encodeURIComponent(row.id_soal)}&archived_at=is.null&limit=1`,
    accessToken
  );
  if (dup.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_QUESTION_ID',
      userMessage: `Kode soal "${row.id_soal}" sudah ada pada paket "${row.paket_id}".`,
      recoveryHint: 'Gunakan ID Soal unik atau sunting butir soal yang sudah terdaftar.',
      isAuthExpired: false,
    });
  }

  // Always use return=minimal (or safe select without kunci_jawaban) because authenticated lacks SELECT on kunci_jawaban
  await mutateInsforgeRecords('questions', 'POST', accessToken, [row], {
    prefer: 'return=minimal',
  });
}

export async function updateAdminQuestion(
  accessToken: string,
  paketId: string,
  questionId: string,
  input: AdminQuestionUpsertInput,
  currentActiveQuestionCount?: number,
  options: { teacherMode?: boolean } = {}
): Promise<void> {
  const { packageUuid, packageStatus } = await fetchEditablePackageContext(
    accessToken,
    paketId,
    options
  );
  const cleanPaket = paketId.trim();
  const batchDedupeCache = new Map<string, import('./examMedia').ExamMediaVariantDescriptor>();
  const { resolvedInput, mediaKeys } = await uploadAndResolveQuestionMedia(
    accessToken,
    cleanPaket,
    input,
    batchDedupeCache
  );
  const prepared = sanitizeAndPrepareQuestionRow(packageUuid, cleanPaket, resolvedInput, mediaKeys);

  if (
    packageStatus === 'AKTIF' &&
    prepared.status !== 'AKTIF' &&
    typeof currentActiveQuestionCount === 'number' &&
    currentActiveQuestionCount <= 1
  ) {
    throw new InsforgeApiError({
      status: 409,
      code: 'LAST_ACTIVE_QUESTION_LOCKED',
      userMessage: `Paket "${prepared.paket_id}" berstatus AKTIF sehingga tidak boleh menyisakan 0 soal aktif.`,
      recoveryHint: 'Ubah status paket menjadi DRAFT terlebih dahulu sebelum mengarsipkan seluruh soal.',
      isAuthExpired: false,
    });
  }

  const dupOther = await queryInsforgeRecords<{ id: string }>(
    `questions?select=id&paket_id=eq.${encodeURIComponent(prepared.paket_id)}&id_soal=eq.${encodeURIComponent(prepared.id_soal)}&id=neq.${encodeURIComponent(questionId)}&archived_at=is.null&limit=1`,
    accessToken
  );
  if (dupOther.length > 0) {
    throw new InsforgeApiError({
      status: 409,
      code: 'DUPLICATE_QUESTION_ID',
      userMessage: `Kode soal "${prepared.id_soal}" sudah dipakai butir lain di paket "${prepared.paket_id}".`,
      recoveryHint: 'Pilih kode ID Soal yang berbeda.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords(
    `questions?id=eq.${encodeURIComponent(questionId)}&paket_id=eq.${encodeURIComponent(prepared.paket_id)}`,
    'PATCH',
    accessToken,
    {
      id_soal: prepared.id_soal,
      urutan: prepared.urutan,
      jenis_soal: prepared.jenis_soal,
      pertanyaan_html: prepared.pertanyaan_html,
      opsi_a: prepared.opsi_a,
      opsi_b: prepared.opsi_b,
      opsi_c: prepared.opsi_c,
      opsi_d: prepared.opsi_d,
      opsi_e: prepared.opsi_e,
      kunci_jawaban: prepared.kunci_jawaban,
      media_keys: prepared.media_keys,
      poin: prepared.poin,
      status: prepared.status,
      ...(prepared.pembahasan !== undefined ? { pembahasan: prepared.pembahasan } : {}),
    },
    { prefer: 'return=minimal' }
  );
}

export async function duplicateAdminQuestion(
  accessToken: string,
  paketId: string,
  source: AdminQuestionRecord,
  existingIds: string[],
  nextUrutan: number,
  options: { teacherMode?: boolean } = {}
): Promise<string> {
  const base = source.id_soal.replace(/-SALIN(?:-\d+)?$/i, '');
  let candidate = `${base}-SALIN`;
  let counter = 2;
  const taken = new Set(existingIds.map((id) => id.trim().toUpperCase()));
  while (taken.has(candidate.toUpperCase())) {
    candidate = `${base}-SALIN-${counter}`;
    counter += 1;
  }

  await createAdminQuestion(
    accessToken,
    paketId,
    {
      id_soal: candidate,
      urutan: nextUrutan,
      jenis_soal: source.jenis_soal,
      pertanyaan_html: source.pertanyaan_html,
      opsi_a: source.opsi_a,
      opsi_b: source.opsi_b,
      opsi_c: source.opsi_c,
      opsi_d: source.opsi_d,
      opsi_e: source.opsi_e,
      kunci_jawaban: source.kunci_jawaban,
      media_keys: source.media_keys,
      poin: source.poin,
      status: 'AKTIF',
      ...(source.pembahasan !== undefined ? { pembahasan: source.pembahasan } : {}),
    },
    options
  );
  return candidate;
}

export async function setAdminQuestionStatus(
  accessToken: string,
  paketId: string,
  questionId: string,
  nextStatus: 'AKTIF' | 'NONAKTIF',
  otherActiveQuestionsCount: number,
  options: { teacherMode?: boolean } = {}
): Promise<void> {
  const { packageStatus } = await fetchEditablePackageContext(accessToken, paketId, options);
  if (packageStatus === 'AKTIF' && nextStatus !== 'AKTIF' && otherActiveQuestionsCount < 1) {
    throw new InsforgeApiError({
      status: 409,
      code: 'LAST_ACTIVE_QUESTION_LOCKED',
      userMessage: `Tidak dapat mengarsipkan soal terakhir pada paket "${paketId}" yang berstatus AKTIF.`,
      recoveryHint: 'Kembalikan status paket ke DRAFT terlebih dahulu bila paket ini belum siap diujikan.',
      isAuthExpired: false,
    });
  }

  await mutateInsforgeRecords(
    `questions?id=eq.${encodeURIComponent(questionId)}&paket_id=eq.${encodeURIComponent(paketId.trim())}`,
    'PATCH',
    accessToken,
    { status: nextStatus },
    { prefer: 'return=minimal' }
  );
}

export async function bulkUpdateAdminPackageStatus(
  accessToken: string,
  input: {
    paketIds: string[];
    status: 'AKTIF' | 'DRAFT' | 'NONAKTIF';
    teacherMode?: boolean;
  }
): Promise<{ updatedCount: number; skippedCount: number }> {
  const uniqueIds = Array.from(new Set(input.paketIds.map((p) => p.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { updatedCount: 0, skippedCount: 0 };

  const packages = await listAdminPackages(accessToken, { teacherMode: input.teacherMode });
  const pkgMap = new Map(packages.map((p) => [p.paket_id, p]));
  const eligible: string[] = [];
  let skippedCount = 0;

  for (const id of uniqueIds) {
    const pkg = pkgMap.get(id);
    if (!pkg) {
      skippedCount += 1;
      continue;
    }
    if (input.status === 'AKTIF' && pkg.active_question_count === 0) {
      skippedCount += 1;
      continue;
    }
    if (input.status !== 'AKTIF' && pkg.active_attempt_count > 0) {
      skippedCount += 1;
      continue;
    }
    eligible.push(id);
  }

  for (let i = 0; i < eligible.length; i += 50) {
    const chunk = eligible.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `question_packages?paket_id=in.(${encodeURIComponent(inExpr)})`,
      'PATCH',
      accessToken,
      { status: input.status }
    );
  }

  return { updatedCount: eligible.length, skippedCount };
}

export async function bulkUpdateAdminQuestionsStatus(
  accessToken: string,
  input: {
    paketId: string;
    questionIds: string[];
    status: 'AKTIF' | 'NONAKTIF';
    totalActiveQuestionsInPackage: number;
    selectedActiveCount: number;
    teacherMode?: boolean;
  }
): Promise<{ updatedCount: number }> {
  const uniqueIds = Array.from(new Set(input.questionIds.map((q) => q.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { updatedCount: 0 };

  const { packageStatus } = await fetchEditablePackageContext(accessToken, input.paketId, {
    teacherMode: input.teacherMode,
  });
  const remainingActive = input.totalActiveQuestionsInPackage - input.selectedActiveCount;
  if (packageStatus === 'AKTIF' && input.status !== 'AKTIF' && remainingActive < 1) {
    throw new InsforgeApiError({
      status: 409,
      code: 'LAST_ACTIVE_QUESTION_LOCKED',
      userMessage: `Paket "${input.paketId}" berstatus AKTIF dan minimal harus menyisakan 1 soal aktif.`,
      recoveryHint: 'Sisakan minimal 1 soal aktif atau ubah status paket menjadi DRAFT terlebih dahulu.',
      isAuthExpired: false,
    });
  }

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50);
    const inExpr = chunk.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    await mutateInsforgeRecords(
      `questions?paket_id=eq.${encodeURIComponent(input.paketId.trim())}&id=in.(${encodeURIComponent(inExpr)})`,
      'PATCH',
      accessToken,
      { status: input.status },
      { prefer: 'return=minimal' }
    );
  }
  return { updatedCount: uniqueIds.length };
}

export async function reorderAdminQuestions(
  accessToken: string,
  paketId: string,
  orderedQuestionIds: string[],
  options: { teacherMode?: boolean } = {}
): Promise<void> {
  await fetchEditablePackageContext(accessToken, paketId, options);
  const cleanPaket = paketId.trim();

  for (let i = 0; i < orderedQuestionIds.length; i += 1) {
    const qId = orderedQuestionIds[i]!;
    await mutateInsforgeRecords(
      `questions?id=eq.${encodeURIComponent(qId)}&paket_id=eq.${encodeURIComponent(cleanPaket)}&select=${QUESTION_BANK_SAFE_SELECT}`,
      'PATCH',
      accessToken,
      { urutan: i + 1 },
      { prefer: 'return=minimal' }
    );
  }
}

export async function bulkImportQuestionsToPackage(
  accessToken: string,
  params: {
    paketId: string;
    mode: 'MERGE_UPSERT' | 'REPLACE_PACKAGE';
    rows: AdminQuestionUpsertInput[];
    teacherMode?: boolean;
  }
): Promise<AdminBulkImportResult> {
  const cleanPaket = params.paketId.trim();
  const { packageUuid, packageStatus } = await fetchEditablePackageContext(
    accessToken,
    cleanPaket,
    { teacherMode: params.teacherMode }
  );

  if (params.rows.length === 0) {
    throw new InsforgeApiError({
      status: 400,
      code: 'NO_IMPORT_ROWS',
      userMessage: 'Tidak ada baris soal terpilih untuk disimpan.',
      recoveryHint: 'Centang minimal 1 baris soal yang valid sebelum melakukan konfirmasi impor.',
      isAuthExpired: false,
    });
  }

  const batchDedupeCache = new Map<string, import('./examMedia').ExamMediaVariantDescriptor>();
  const preparedRows: Array<ReturnType<typeof sanitizeAndPrepareQuestionRow>> = [];
  for (let idx = 0; idx < params.rows.length; idx += 1) {
    const r = params.rows[idx]!;
    const { resolvedInput, mediaKeys } = await uploadAndResolveQuestionMedia(
      accessToken,
      cleanPaket,
      r,
      batchDedupeCache
    );
    preparedRows.push(
      sanitizeAndPrepareQuestionRow(
        packageUuid,
        cleanPaket,
        {
          ...resolvedInput,
          urutan: r.urutan > 0 ? r.urutan : idx + 1,
        },
        mediaKeys
      )
    );
  }

  // Deduplicate check across incoming batch
  const seen = new Set<string>();
  for (const r of preparedRows) {
    const key = r.id_soal.toUpperCase();
    if (seen.has(key)) {
      throw new InsforgeApiError({
        status: 409,
        code: 'DUPLICATE_IN_BATCH',
        userMessage: `ID Soal "${r.id_soal}" muncul lebih dari sekali di dalam daftar impor.`,
        recoveryHint: 'Perbaiki ID Soal ganda pada daftar pemeriksaan sebelum menyimpan.',
        isAuthExpired: false,
      });
    }
    seen.add(key);
  }

  const hasActiveInserted = preparedRows.some((r) => r.status === 'AKTIF');

  if (params.mode === 'REPLACE_PACKAGE') {
    if (packageStatus === 'AKTIF' && !hasActiveInserted) {
      throw new InsforgeApiError({
        status: 409,
        code: 'EMPTY_PACKAGE_CANNOT_ACTIVATE',
        userMessage: `Mode Timpa Paket membutuhkan minimal 1 soal berstatus AKTIF karena paket "${cleanPaket}" sedang AKTIF.`,
        recoveryHint: 'Aktifkan minimal 1 butir soal pada daftar pemeriksaan atau pilih mode Gabung/Update.',
        isAuthExpired: false,
      });
    }

    if (packageStatus === 'AKTIF') {
      await mutateInsforgeRecords(
        `question_packages?paket_id=eq.${encodeURIComponent(cleanPaket)}`,
        'PATCH',
        accessToken,
        { status: 'DRAFT' },
        { prefer: 'return=minimal' }
      );
    }

    await mutateInsforgeRecords(
      `questions?paket_id=eq.${encodeURIComponent(cleanPaket)}`,
      'DELETE',
      accessToken,
      undefined,
      { prefer: 'return=minimal' }
    );
  }

  let existingMap = new Map<string, string>();
  if (params.mode === 'MERGE_UPSERT') {
    const existingRows = await queryInsforgeRecords<{ id: string; id_soal: string }>(
      `questions?select=id,id_soal&paket_id=eq.${encodeURIComponent(cleanPaket)}&archived_at=is.null`,
      accessToken
    );
    existingMap = new Map(existingRows.map((r) => [r.id_soal.trim().toUpperCase(), r.id]));
  }

  const toInsert: typeof preparedRows = [];
  const toUpdate: Array<{ id: string; row: (typeof preparedRows)[number] }> = [];
  for (const r of preparedRows) {
    const existingId = existingMap.get(r.id_soal.toUpperCase());
    if (existingId) {
      toUpdate.push({ id: existingId, row: r });
    } else {
      toInsert.push(r);
    }
  }

  // Batch POST for new questions and explicit PATCH (no ON CONFLICT DO UPDATE) so PostgreSQL column-level
  // REVOKE SELECT on kunci_jawaban is strictly preserved without 42501 privilege escalation.
  const CHUNK_SIZE = 25;
  let batchCount = 0;
  for (let start = 0; start < toInsert.length; start += CHUNK_SIZE) {
    const chunk = toInsert.slice(start, start + CHUNK_SIZE);
    batchCount += 1;
    await mutateInsforgeRecords('questions', 'POST', accessToken, chunk, {
      prefer: 'return=minimal',
    });
  }

  for (const { id, row } of toUpdate) {
    batchCount += 1;
    await mutateInsforgeRecords(
      `questions?id=eq.${encodeURIComponent(id)}&paket_id=eq.${encodeURIComponent(cleanPaket)}`,
      'PATCH',
      accessToken,
      {
        urutan: row.urutan,
        jenis_soal: row.jenis_soal,
        pertanyaan_html: row.pertanyaan_html,
        opsi_a: row.opsi_a,
        opsi_b: row.opsi_b,
        opsi_c: row.opsi_c,
        opsi_d: row.opsi_d,
        opsi_e: row.opsi_e,
        kunci_jawaban: row.kunci_jawaban,
        media_keys: row.media_keys,
        poin: row.poin,
        status: row.status,
      },
      { prefer: 'return=minimal' }
    );
  }

  if (params.mode === 'REPLACE_PACKAGE' && packageStatus === 'AKTIF' && hasActiveInserted) {
    await mutateInsforgeRecords(
      `question_packages?paket_id=eq.${encodeURIComponent(cleanPaket)}`,
      'PATCH',
      accessToken,
      { status: 'AKTIF' },
      { prefer: 'return=minimal' }
    );
  }

  return {
    committedCount: preparedRows.length,
    mode: params.mode,
    batchCount,
  };
}

export * from '@/lib/l41Api';
