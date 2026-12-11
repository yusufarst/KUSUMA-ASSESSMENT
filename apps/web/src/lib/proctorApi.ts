import {
  compareGroupRoomsNumerically,
  comparePhysicalRoomsNumerically,
  compareSessionsChronologically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import { callInsforgeRpc, InsforgeApiError, queryInsforgeRecords } from '@/lib/insforge';
import { fetchCurrentExamPeriod, filterRowsByCurrentPeriod } from '@/lib/periodScope';
import type { ProctorParticipantStatus } from '@/types/domain';

interface RawProctorSessionAssignment {
  id_penugasan: string;
  sesi_id: string;
  id_pengawas: string;
  ruang_id: string;
  period_id?: string | null;
  status: 'AKTIF' | 'NONAKTIF';
}

interface RawPracticeProctorAssignment {
  id_penugasan: string;
  id_pengawas: string;
  paket_id: string;
  kelas: string;
  status: 'AKTIF' | 'NONAKTIF';
}

interface RawExamSessionRow {
  sesi_id: string;
  nama_sesi: string;
  tanggal: string | null;
  jam_mulai: string | null;
  jam_selesai: string | null;
  durasi_menit: number;
  status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
}

interface RawRoomRow {
  ruang_id: string;
  nama_ruang: string;
  kapasitas: number;
  status: 'AKTIF' | 'NONAKTIF';
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  group_slot?: 'A' | 'B' | null;
}

interface RawPhysicalRoomRow {
  physical_room_id: string;
  nama_ruang_fisik: string;
  kapasitas_fisik: number;
  group_a_ruang_id: string | null;
  group_b_ruang_id: string | null;
}

interface RawPackageRow {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  durasi_menit: number;
  status: 'AKTIF' | 'DRAFT';
}

interface RawStudentRow {
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  status: 'AKTIF' | 'NONAKTIF';
}

interface RawExamParticipantRow {
  peserta_id: string;
  sesi_id: string;
  id_siswa: string;
  paket_id: string;
  mapel: string;
  ruang_id: string;
  status: 'AKTIF' | 'NONAKTIF';
  pilihan_status: string | null;
}

interface RawPracticeStudentAssignmentRow {
  id_penugasan: string;
  id_siswa: string;
  paket_id: string;
  status: 'AKTIF' | 'NONAKTIF';
}

interface RawExamAttemptRow {
  id: string;
  attempt_code: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  ruang_id: string | null;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
  first_login_at: string | null;
  started_at: string | null;
  deadline_at: string | null;
  submitted_at: string | null;
  reset_count: number;
  answer_reset_at: string | null;
  updated_at: string;
}

interface RawViolationStateRow {
  attempt_id: string;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  token_purpose: 'VIOLATION' | 'REENTRY' | null;
  token_expires_at: string | null;
  pending_grace_until: string | null;
  pending_reason: string | null;
  is_blocked: boolean;
  is_stopped: boolean;
  last_heartbeat_at: string | null;
  last_violation_reason: string | null;
  updated_at: string;
}

interface RawViolationLogRow {
  id_pelanggaran: string;
  attempt_id: string | null;
  sesi_id: string | null;
  paket_id: string | null;
  id_siswa: string;
  jenis: string;
  tingkat: string;
  keterangan: string | null;
  tindakan: string | null;
  actor_role: string | null;
  created_at: string;
}

interface RawExamResultRow {
  id_hasil: string;
  attempt_id: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  waktu_mulai: string | null;
  waktu_selesai: string | null;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  nilai: number;
  status: 'SELESAI' | 'DIBERHENTIKAN';
}

export interface ProctorOfficialAssignment {
  id_penugasan: string;
  sesi_id: string;
  ruang_id: string;
  nama_sesi: string;
  tanggal: string | null;
  jam_mulai: string | null;
  jam_selesai: string | null;
  durasi_menit: number;
  session_status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
  nama_ruang: string;
  kapasitas: number;
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  physical_capacity?: number;
  companion_ruang_ids?: string[];
  companion_group_labels?: string[];
}

export interface ProctorPracticeAssignment {
  id_penugasan: string;
  paket_id: string;
  kelas: string;
  nama_paket: string;
  mapel: string;
  durasi_menit: number;
  package_status: 'AKTIF' | 'DRAFT';
}

export interface LiveViolationLogEntry {
  id_pelanggaran: string;
  waktuWib: string;
  jenisLabel: string;
  tindakanLabel: string;
  tingkat: string;
}

export interface LiveProctorParticipantRow {
  participantKey: string;
  attempt_id: string | null;
  peserta_id: string;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  sesi_id: string;
  ruang_id: string;
  nama_ruang_kelompok?: string;
  nama_ruang_fisik?: string | null;
  grade_label?: string;
  status: ProctorParticipantStatus;
  attempt_raw_status: RawExamAttemptRow['status'] | 'NOT_STARTED';
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  pending_reason: string | null;
  pending_grace_until: string | null;
  is_blocked?: boolean;
  is_stopped?: boolean;
  reset_count: number;
  started_at_wib: string | null;
  submitted_at_wib: string | null;
  last_heartbeat_at: string | null;
  last_activity_wib: string | null;
  authorized_progress_text: string | null;
  is_completed_selesai: boolean;
  violationHistory: LiveViolationLogEntry[];
}

export interface LiveProctorRoomSummary {
  sesi_id: string;
  ruang_id: string;
  nama_ruang: string;
  kapasitas: number;
  total: number;
  help: number;
  inProgress: number;
  done: number;
  notStarted: number;
  stopped: number;
  pct: number;
}

export interface LivePracticeParticipantRow {
  rowKey: string;
  attempt_id: string | null;
  id_siswa: string;
  nis: string;
  nama: string;
  kelas: string;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED';
  started_at_wib: string | null;
  submitted_at_wib: string | null;
  authorized_progress_text: string | null;
  score_text: string | null;
  practiceWarningCount: number;
  warningHistory: LiveViolationLogEntry[];
}

export interface IssueProctorTokenRpcResponse {
  attempt_id: string;
  purpose: 'VIOLATION' | 'REENTRY';
  token_code: string;
  expires_at: string;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  server_now: string;
}

export interface ResetParticipantAttemptRpcResponse {
  reset: boolean;
  attempt_id: string;
  reset_count: number;
  answer_reset_at: string | null;
  answers_cleared: number;
  server_now: string;
}

export interface StopParticipantAttemptRpcResponse {
  submitted: boolean;
  attempt_id: string;
  status: string;
  server_now: string;
}

export function formatWibTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;
  try {
    const formatted = new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(dt);
    return `${formatted.replaceAll('.', ':')} WIB`;
  } catch {
    return iso;
  }
}

export function deriveLiveProctorParticipantStatus(
  attempt: Pick<RawExamAttemptRow, 'status'> | null | undefined,
  vs: Pick<RawViolationStateRow, 'is_stopped' | 'is_blocked' | 'pending_reason' | 'pending_grace_until'> | null | undefined
): ProctorParticipantStatus {
  if (!attempt || attempt.status === 'NOT_STARTED') return 'NOT_STARTED';
  if (attempt.status === 'STOPPED' || vs?.is_stopped) return 'STOPPED';
  if (attempt.status === 'SUBMITTED' || attempt.status === 'TIMED_OUT') return 'SUBMITTED';
  if (vs?.is_blocked) {
    return vs.pending_reason === 'VIOLATION_TOKEN_REQUIRED'
      ? 'BLOCKED_VIOLATION'
      : 'NEED_REENTRY_CODE';
  }
  if (vs?.pending_grace_until) {
    return 'GRACE_25S';
  }
  return 'IN_PROGRESS';
}

export async function fetchProctorAssignments(accessToken: string): Promise<{
  officialAssignments: ProctorOfficialAssignment[];
  practiceAssignments: ProctorPracticeAssignment[];
}> {
  const [currentPeriod, rawOfficial, rawPractice, sessionsRaw, physicalRooms, rooms, packagesRaw] =
    await Promise.all([
      fetchCurrentExamPeriod(accessToken),
      queryInsforgeRecords<RawProctorSessionAssignment>(
        'proctor_session_assignments?select=id_penugasan,sesi_id,id_pengawas,ruang_id,period_id,status&status=eq.AKTIF&archived_at=is.null',
        accessToken
      ),
      queryInsforgeRecords<RawPracticeProctorAssignment>(
        'practice_proctor_assignments?select=id_penugasan,id_pengawas,paket_id,kelas,status&status=eq.AKTIF&archived_at=is.null',
        accessToken
      ),
      queryInsforgeRecords<RawExamSessionRow & { period_id?: string | null }>(
        'exam_sessions?select=sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,period_id,status&archived_at=is.null',
        accessToken
      ),
      queryInsforgeRecords<RawPhysicalRoomRow>(
        'physical_rooms?select=physical_room_id,nama_ruang_fisik,kapasitas_fisik,group_a_ruang_id,group_b_ruang_id&archived_at=is.null',
        accessToken
      ).catch(() => [] as RawPhysicalRoomRow[]),
      queryInsforgeRecords<RawRoomRow>(
        'rooms?select=ruang_id,nama_ruang,kapasitas,status,physical_room_id,nama_ruang_fisik,group_slot&archived_at=is.null',
        accessToken
      ),
      queryInsforgeRecords<RawPackageRow & { period_id?: string | null }>(
        'question_packages?select=paket_id,nama_paket,mapel,durasi_menit,period_id,status&archived_at=is.null',
        accessToken
      ),
    ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const sessions = filterRowsByCurrentPeriod(sessionsRaw, activePeriodId, 'ACTIVE_ONLY');
  const packages = filterRowsByCurrentPeriod(packagesRaw, activePeriodId, 'ACTIVE_ONLY');
  const activeSessionSet = new Set(sessions.map((s) => s.sesi_id));
  const officialRows = filterRowsByCurrentPeriod(rawOfficial, activePeriodId, 'ACTIVE_ONLY').filter(
    (a) => sessions.length === 0 || activeSessionSet.has(a.sesi_id)
  );

  const sessionMap = new Map(sessions.map((s) => [s.sesi_id, s]));
  const roomMap = new Map(rooms.map((r) => [r.ruang_id, r]));
  const physMap = new Map(physicalRooms.map((pr) => [pr.physical_room_id, pr]));
  const pkgMap = new Map(packages.map((p) => [p.paket_id, p]));

  const officialAssignments: ProctorOfficialAssignment[] = officialRows.map((a) => {
    const s = sessionMap.get(a.sesi_id);
    const r = roomMap.get(a.ruang_id);
    const phys = r?.physical_room_id ? physMap.get(r.physical_room_id) : undefined;
    const companionIds = phys
      ? [phys.group_a_ruang_id, phys.group_b_ruang_id].filter((id): id is string => Boolean(id))
      : r?.physical_room_id
        ? rooms.filter((rm) => rm.physical_room_id === r.physical_room_id).map((rm) => rm.ruang_id)
        : [a.ruang_id];
    const uniqueCompanions = Array.from(new Set([a.ruang_id, ...companionIds]));
    return {
      id_penugasan: a.id_penugasan,
      sesi_id: a.sesi_id,
      ruang_id: a.ruang_id,
      nama_sesi: s?.nama_sesi || a.sesi_id,
      tanggal: s?.tanggal ?? null,
      jam_mulai: s?.jam_mulai ?? null,
      jam_selesai: s?.jam_selesai ?? null,
      durasi_menit: s?.durasi_menit ?? 90,
      session_status: s?.status ?? 'AKTIF',
      nama_ruang: r?.nama_ruang || a.ruang_id,
      kapasitas: phys?.kapasitas_fisik ?? r?.kapasitas ?? 36,
      physical_room_id: r?.physical_room_id ?? phys?.physical_room_id ?? null,
      nama_ruang_fisik: phys?.nama_ruang_fisik ?? r?.nama_ruang_fisik ?? null,
      physical_capacity: phys?.kapasitas_fisik ?? r?.kapasitas ?? 36,
      companion_ruang_ids: uniqueCompanions,
      companion_group_labels: uniqueCompanions.map((id) => roomMap.get(id)?.nama_ruang || id),
    };
  });

  officialAssignments.sort(
    (a, b) =>
      compareSessionsChronologically(a, b) ||
      comparePhysicalRoomsNumerically(
        { physical_room_id: a.physical_room_id, nama_ruang_fisik: a.nama_ruang_fisik },
        { physical_room_id: b.physical_room_id, nama_ruang_fisik: b.nama_ruang_fisik }
      ) ||
      compareGroupRoomsNumerically(a, b)
  );

  const practiceAssignments: ProctorPracticeAssignment[] = rawPractice.map((p) => {
    const pkg = pkgMap.get(p.paket_id);
    return {
      id_penugasan: p.id_penugasan,
      paket_id: p.paket_id,
      kelas: p.kelas,
      nama_paket: pkg?.nama_paket || p.paket_id,
      mapel: pkg?.mapel || p.paket_id,
      durasi_menit: pkg?.durasi_menit ?? 45,
      package_status: pkg?.status ?? 'AKTIF',
    };
  });

  return { officialAssignments, practiceAssignments };
}

interface RawProctorRoomMetricRow {
  ruang_id: string;
  total: number;
  help: number;
  in_progress: number;
  done: number;
  not_started: number;
  stopped: number;
}

interface RawProctorRoomSnapshotResponse {
  period_id?: string | null;
  server_now?: string;
  target_room_ids?: string[];
  participants?: Array<RawExamParticipantRow & { period_id?: string | null }>;
  attempts?: Array<RawExamAttemptRow & { period_id?: string | null }>;
  students?: RawStudentRow[];
  rooms?: RawRoomRow[];
  packages?: Array<RawPackageRow & { period_id?: string | null }>;
  violation_states?: RawViolationStateRow[];
  violation_logs?: Array<RawViolationLogRow & { period_id?: string | null }>;
  results?: Array<RawExamResultRow & { period_id?: string | null }>;
  room_metrics?: RawProctorRoomMetricRow[];
}

function isMissingSnapshotRpcError(err: unknown): boolean {
  if (!(err instanceof InsforgeApiError)) return false;
  if (err.status === 404) return true;
  const hay = `${err.code} ${err.message} ${err.userMessage}`.toUpperCase();
  return hay.includes('PGRST202') || hay.includes('RPC_GET_PROCTOR_ROOM_SNAPSHOT');
}

export async function fetchProctorOfficialRoomData(
  accessToken: string,
  args: {
    sesiId: string;
    ruangId: string;
    officialAssignments: ProctorOfficialAssignment[];
  }
): Promise<{
  participants: LiveProctorParticipantRow[];
  roomSummaries: LiveProctorRoomSummary[];
  fetchedAtWib: string;
}> {
  const encodedSesi = encodeURIComponent(args.sesiId);
  const encodedRuang = encodeURIComponent(args.ruangId);

  const selectedAssign = args.officialAssignments.find(
    (a) => a.sesi_id === args.sesiId && a.ruang_id === args.ruangId
  );
  let targetRoomIds =
    selectedAssign?.companion_ruang_ids && selectedAssign.companion_ruang_ids.length > 0
      ? selectedAssign.companion_ruang_ids
      : [args.ruangId];

  let activePeriodId: string | null = null;
  let sessionParticipantsRaw: Array<RawExamParticipantRow & { period_id?: string | null }> = [];
  let sessionAttemptsRaw: Array<RawExamAttemptRow & { period_id?: string | null }> = [];
  let students: RawStudentRow[] = [];
  let rooms: RawRoomRow[] = [];
  let packagesRaw: Array<RawPackageRow & { period_id?: string | null }> = [];
  let violationStates: RawViolationStateRow[] = [];
  let roomViolationLogsRaw: Array<RawViolationLogRow & { period_id?: string | null }> = [];
  let roomResultsRaw: Array<RawExamResultRow & { period_id?: string | null }> = [];
  let snapshotRoomMetrics: RawProctorRoomMetricRow[] | null = null;

  let loadedViaSnapshotRpc = false;
  try {
    const snap = await callInsforgeRpc<RawProctorRoomSnapshotResponse>(
      'rpc_get_proctor_room_snapshot',
      accessToken,
      {
        p_sesi_id: args.sesiId,
        p_ruang_id: args.ruangId,
      }
    );
    if (snap && Array.isArray(snap.participants)) {
      loadedViaSnapshotRpc = true;
      activePeriodId = snap.period_id ?? null;
      if (Array.isArray(snap.target_room_ids) && snap.target_room_ids.length > 0) {
        targetRoomIds = snap.target_room_ids;
      }
      sessionParticipantsRaw = snap.participants;
      sessionAttemptsRaw = Array.isArray(snap.attempts) ? snap.attempts : [];
      students = Array.isArray(snap.students) ? snap.students : [];
      rooms = Array.isArray(snap.rooms) ? snap.rooms : [];
      packagesRaw = Array.isArray(snap.packages) ? snap.packages : [];
      violationStates = Array.isArray(snap.violation_states) ? snap.violation_states : [];
      roomViolationLogsRaw = Array.isArray(snap.violation_logs) ? snap.violation_logs : [];
      roomResultsRaw = Array.isArray(snap.results) ? snap.results : [];
      snapshotRoomMetrics = Array.isArray(snap.room_metrics) ? snap.room_metrics : null;
    }
  } catch (err) {
    if (!isMissingSnapshotRpcError(err)) {
      throw err;
    }
  }

  const targetRoomSet = new Set(targetRoomIds);

  if (!loadedViaSnapshotRpc) {
    const ruangInExpr = targetRoomIds.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const ruangQueryFilter =
      targetRoomIds.length > 1
        ? `ruang_id=in.(${encodeURIComponent(ruangInExpr)})`
        : `ruang_id=eq.${encodedRuang}`;

    const [
      currentPeriod,
      legacyParticipants,
      legacyAttempts,
      legacyStudents,
      legacyRooms,
      legacyPackages,
      legacyViolationStates,
      legacyViolationLogs,
      legacyResults,
    ] = await Promise.all([
      fetchCurrentExamPeriod(accessToken),
      queryInsforgeRecords<RawExamParticipantRow & { period_id?: string | null }>(
        `exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,status,pilihan_status,period_id&sesi_id=eq.${encodedSesi}&status=eq.AKTIF&archived_at=is.null`,
        accessToken
      ),
      queryInsforgeRecords<RawExamAttemptRow & { period_id?: string | null }>(
        `exam_attempts?select=id,attempt_code,mode,sesi_id,paket_id,id_siswa,ruang_id,status,first_login_at,started_at,deadline_at,submitted_at,reset_count,answer_reset_at,updated_at,period_id&mode=eq.OFFICIAL&sesi_id=eq.${encodedSesi}`,
        accessToken
      ),
      queryInsforgeRecords<RawStudentRow>(
        'students?select=id_siswa,nis,nama,kelas,status',
        accessToken
      ),
      queryInsforgeRecords<RawRoomRow>(
        'rooms?select=ruang_id,nama_ruang,kapasitas,status,physical_room_id,nama_ruang_fisik,group_slot&archived_at=is.null',
        accessToken
      ).catch(() => [] as RawRoomRow[]),
      queryInsforgeRecords<RawPackageRow & { period_id?: string | null }>(
        'question_packages?select=paket_id,nama_paket,mapel,durasi_menit,status,period_id&archived_at=is.null',
        accessToken
      ),
      queryInsforgeRecords<RawViolationStateRow>(
        'violation_states?select=attempt_id,violation_count,violation_tokens_used,reentry_tokens_used,token_purpose,token_expires_at,pending_grace_until,pending_reason,is_blocked,is_stopped,last_heartbeat_at,last_violation_reason,updated_at',
        accessToken
      ),
      queryInsforgeRecords<RawViolationLogRow & { period_id?: string | null }>(
        `violation_logs?select=id_pelanggaran,attempt_id,sesi_id,paket_id,id_siswa,jenis,tingkat,keterangan,tindakan,actor_role,created_at,period_id&sesi_id=eq.${encodedSesi}&${ruangQueryFilter}&order=created_at.desc`,
        accessToken
      ),
      queryInsforgeRecords<RawExamResultRow & { period_id?: string | null }>(
        `exam_results?select=id_hasil,attempt_id,mode,sesi_id,paket_id,id_siswa,waktu_mulai,waktu_selesai,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,status,period_id&mode=eq.OFFICIAL&sesi_id=eq.${encodedSesi}&${ruangQueryFilter}&archived_at=is.null`,
        accessToken
      ),
    ]);

    activePeriodId = currentPeriod?.period_id ?? null;
    sessionParticipantsRaw = legacyParticipants;
    sessionAttemptsRaw = legacyAttempts;
    students = legacyStudents;
    rooms = legacyRooms;
    packagesRaw = legacyPackages;
    violationStates = legacyViolationStates;
    roomViolationLogsRaw = legacyViolationLogs;
    roomResultsRaw = legacyResults;
  }

  const sessionParticipants = filterRowsByCurrentPeriod(sessionParticipantsRaw, activePeriodId, 'ACTIVE_ONLY');
  const sessionAttempts = filterRowsByCurrentPeriod(sessionAttemptsRaw, activePeriodId, 'ACTIVE_ONLY');
  const packages = filterRowsByCurrentPeriod(packagesRaw, activePeriodId, 'ACTIVE_ONLY');
  const roomViolationLogs = filterRowsByCurrentPeriod(roomViolationLogsRaw, activePeriodId, 'ACTIVE_ONLY');
  const roomResults = filterRowsByCurrentPeriod(roomResultsRaw, activePeriodId, 'ACTIVE_ONLY');

  const studentById = new Map(students.map((s) => [s.id_siswa, s]));
  const roomById = new Map(rooms.map((r) => [r.ruang_id, r]));
  const pkgById = new Map(packages.map((p) => [p.paket_id, p]));
  const vsByAttemptId = new Map(violationStates.map((v) => [v.attempt_id, v]));
  const resultByAttemptId = new Map(roomResults.map((r) => [r.attempt_id, r]));

  const attemptByKey = new Map<string, RawExamAttemptRow>();
  for (const att of sessionAttempts) {
    attemptByKey.set(`${att.sesi_id}:${att.ruang_id}:${att.id_siswa}`, att);
  }

  const logsByAttemptOrStudent = new Map<string, LiveViolationLogEntry[]>();
  for (const log of roomViolationLogs) {
    const key = log.attempt_id || log.id_siswa;
    const arr = logsByAttemptOrStudent.get(key) ?? [];
    arr.push({
      id_pelanggaran: log.id_pelanggaran,
      waktuWib: formatWibTime(log.created_at) ?? log.created_at,
      jenisLabel: log.keterangan || log.jenis,
      tindakanLabel: log.tindakan || log.tingkat,
      tingkat: log.tingkat,
    });
    logsByAttemptOrStudent.set(key, arr);
  }

  const roomRows = sessionParticipants.filter((ep) => targetRoomSet.has(ep.ruang_id));
  const participants: LiveProctorParticipantRow[] = roomRows.map((ep) => {
    const st = studentById.get(ep.id_siswa);
    const rmMeta = roomById.get(ep.ruang_id);
    const pkg = pkgById.get(ep.paket_id);
    const att = attemptByKey.get(`${ep.sesi_id}:${ep.ruang_id}:${ep.id_siswa}`) ?? null;
    const vs = att ? vsByAttemptId.get(att.id) ?? null : null;
    const res = att ? resultByAttemptId.get(att.id) ?? null : null;
    const kelasText = st?.kelas || '-';
    const gradeMatch = kelasText.match(/^(XII|XI|X)\b/i);
    const gradeLabel = gradeMatch ? gradeMatch[1]!.toUpperCase() : '-';

    const derivedStatus = deriveLiveProctorParticipantStatus(att, vs);
    const history =
      (att ? logsByAttemptOrStudent.get(att.id) : undefined) ??
      logsByAttemptOrStudent.get(ep.id_siswa) ??
      [];

    let authorizedProgressText: string | null = null;
    if (res) {
      const answered = Number(res.jumlah_benar) + Number(res.jumlah_salah);
      const total = answered + Number(res.tidak_dijawab);
      if (total > 0) {
        authorizedProgressText = `${answered}/${total} terjawab`;
      }
    }

    const lastVerifiedTs =
      vs?.last_heartbeat_at ??
      att?.submitted_at ??
      att?.updated_at ??
      att?.started_at ??
      null;

    return {
      participantKey: `${ep.sesi_id}:${ep.ruang_id}:${ep.id_siswa}`,
      attempt_id: att?.id ?? null,
      peserta_id: ep.peserta_id,
      id_siswa: ep.id_siswa,
      nis: st?.nis || ep.id_siswa,
      nama: st?.nama || ep.id_siswa,
      kelas: kelasText,
      grade_label: gradeLabel,
      paket_id: ep.paket_id,
      nama_paket: pkg?.nama_paket || ep.paket_id,
      mapel: ep.mapel || pkg?.mapel || '-',
      sesi_id: ep.sesi_id,
      ruang_id: ep.ruang_id,
      nama_ruang_kelompok: rmMeta?.nama_ruang || ep.ruang_id,
      nama_ruang_fisik: rmMeta?.nama_ruang_fisik ?? selectedAssign?.nama_ruang_fisik ?? null,
      status: derivedStatus,
      attempt_raw_status: att?.status ?? 'NOT_STARTED',
      violation_count: vs?.violation_count ?? 0,
      violation_tokens_used: vs?.violation_tokens_used ?? 0,
      reentry_tokens_used: vs?.reentry_tokens_used ?? 0,
      pending_reason: vs?.pending_reason ?? null,
      pending_grace_until: vs?.pending_grace_until ?? null,
      is_blocked: Boolean(vs?.is_blocked),
      is_stopped: Boolean(vs?.is_stopped),
      reset_count: att?.reset_count ?? 0,
      started_at_wib: formatWibTime(att?.started_at),
      submitted_at_wib: formatWibTime(att?.submitted_at),
      last_heartbeat_at: lastVerifiedTs,
      last_activity_wib: formatWibTime(lastVerifiedTs),
      authorized_progress_text: authorizedProgressText,
      is_completed_selesai:
        att?.status === 'SUBMITTED' || att?.status === 'TIMED_OUT' || res?.status === 'SELESAI',
      violationHistory: history,
    };
  });

  participants.sort(compareStudentsCanonically);

  // Summarize physical rooms assigned to this Proctor in the active session
  const sessionRooms = args.officialAssignments.filter((a) => a.sesi_id === args.sesiId);
  const seenKeys = new Set<string>();
  const dedupedRooms = sessionRooms.filter((a) => {
    const k = a.physical_room_id || a.ruang_id;
    if (seenKeys.has(k)) return false;
    seenKeys.add(k);
    return true;
  });
  const roomSummaries: LiveProctorRoomSummary[] = dedupedRooms.map((rm) => {
    const compSet = new Set(
      rm.companion_ruang_ids && rm.companion_ruang_ids.length > 0
        ? rm.companion_ruang_ids
        : [rm.ruang_id]
    );
    let help = 0;
    let inProgress = 0;
    let done = 0;
    let notStarted = 0;
    let stopped = 0;

    if (snapshotRoomMetrics && snapshotRoomMetrics.length > 0) {
      for (const m of snapshotRoomMetrics) {
        if (!compSet.has(m.ruang_id)) continue;
        help += Number(m.help ?? 0);
        inProgress += Number(m.in_progress ?? 0);
        done += Number(m.done ?? 0);
        notStarted += Number(m.not_started ?? 0);
        stopped += Number(m.stopped ?? 0);
      }
    } else {
      const eps = sessionParticipants.filter((ep) => compSet.has(ep.ruang_id));
      for (const ep of eps) {
        const att = attemptByKey.get(`${ep.sesi_id}:${ep.ruang_id}:${ep.id_siswa}`) ?? null;
        const vs = att ? vsByAttemptId.get(att.id) ?? null : null;
        const st = deriveLiveProctorParticipantStatus(att, vs);
        if (st === 'NEED_REENTRY_CODE' || st === 'BLOCKED_VIOLATION' || st === 'GRACE_25S') {
          help += 1;
        } else if (st === 'IN_PROGRESS') {
          inProgress += 1;
        } else if (st === 'SUBMITTED') {
          done += 1;
        } else if (st === 'STOPPED') {
          stopped += 1;
        } else {
          notStarted += 1;
        }
      }
    }

    const total = help + inProgress + done + notStarted + stopped;
    const pct = total > 0 ? Math.round(((done + stopped) / total) * 100) : 0;

    return {
      sesi_id: rm.sesi_id,
      ruang_id: rm.ruang_id,
      nama_ruang: rm.nama_ruang_fisik
        ? `${rm.nama_ruang_fisik} (${(rm.companion_group_labels ?? [rm.nama_ruang]).join(' + ')})`
        : rm.nama_ruang,
      kapasitas: rm.physical_capacity ?? rm.kapasitas,
      total,
      help,
      inProgress,
      done,
      notStarted,
      stopped,
      pct,
    };
  });

  return {
    participants,
    roomSummaries,
    fetchedAtWib: formatWibTime(new Date().toISOString()) ?? '',
  };
}

export async function fetchProctorPracticeData(
  accessToken: string,
  assignment: ProctorPracticeAssignment
): Promise<{
  participants: LivePracticeParticipantRow[];
  fetchedAtWib: string;
}> {
  const encodedPaket = encodeURIComponent(assignment.paket_id);

  const [studentAssignments, students, attempts, warningLogs, results] = await Promise.all([
    queryInsforgeRecords<RawPracticeStudentAssignmentRow>(
      `practice_package_assignments?select=id_penugasan,id_siswa,paket_id,status&paket_id=eq.${encodedPaket}&status=eq.AKTIF&archived_at=is.null`,
      accessToken
    ),
    queryInsforgeRecords<RawStudentRow>(
      'students?select=id_siswa,nis,nama,kelas,status',
      accessToken
    ),
    queryInsforgeRecords<RawExamAttemptRow>(
      `exam_attempts?select=id,attempt_code,mode,sesi_id,paket_id,id_siswa,ruang_id,status,first_login_at,started_at,deadline_at,submitted_at,reset_count,answer_reset_at,updated_at&mode=eq.PRACTICE&paket_id=eq.${encodedPaket}`,
      accessToken
    ),
    queryInsforgeRecords<RawViolationLogRow>(
      `violation_logs?select=id_pelanggaran,attempt_id,sesi_id,paket_id,id_siswa,jenis,tingkat,keterangan,tindakan,actor_role,created_at&sesi_id=is.null&paket_id=eq.${encodedPaket}&order=created_at.desc`,
      accessToken
    ),
    queryInsforgeRecords<RawExamResultRow>(
      `exam_results?select=id_hasil,attempt_id,mode,sesi_id,paket_id,id_siswa,waktu_mulai,waktu_selesai,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,status&mode=eq.PRACTICE&paket_id=eq.${encodedPaket}&archived_at=is.null`,
      accessToken
    ),
  ]);

  const studentMap = new Map(students.map((s) => [s.id_siswa, s]));
  const attemptByStudent = new Map<string, RawExamAttemptRow>();
  for (const att of attempts) {
    const prev = attemptByStudent.get(att.id_siswa);
    if (!prev || att.updated_at > prev.updated_at) {
      attemptByStudent.set(att.id_siswa, att);
    }
  }
  const resultByAttempt = new Map(results.map((r) => [r.attempt_id, r]));
  const warningsByStudent = new Map<string, LiveViolationLogEntry[]>();
  for (const log of warningLogs) {
    const arr = warningsByStudent.get(log.id_siswa) ?? [];
    arr.push({
      id_pelanggaran: log.id_pelanggaran,
      waktuWib: formatWibTime(log.created_at) ?? log.created_at,
      jenisLabel: log.keterangan || log.jenis,
      tindakanLabel: log.tindakan || log.tingkat,
      tingkat: log.tingkat,
    });
    warningsByStudent.set(log.id_siswa, arr);
  }

  const targetKelas = assignment.kelas.trim().toUpperCase();
  const participants: LivePracticeParticipantRow[] = [];

  for (const sa of studentAssignments) {
    const st = studentMap.get(sa.id_siswa);
    if (!st) continue;
    if (targetKelas !== 'SEMUA' && st.kelas.trim().toUpperCase() !== targetKelas) {
      continue;
    }

    const att = attemptByStudent.get(sa.id_siswa) ?? null;
    const res = att ? resultByAttempt.get(att.id) ?? null : null;
    const warnHistory = warningsByStudent.get(sa.id_siswa) ?? [];

    let status: LivePracticeParticipantRow['status'] = 'NOT_STARTED';
    if (att?.status === 'SUBMITTED' || att?.status === 'TIMED_OUT' || res) {
      status = 'SUBMITTED';
    } else if (att?.status === 'IN_PROGRESS') {
      status = 'IN_PROGRESS';
    }

    let authorizedProgressText: string | null = null;
    let scoreText: string | null = null;
    if (res) {
      const answered = Number(res.jumlah_benar) + Number(res.jumlah_salah);
      const total = answered + Number(res.tidak_dijawab);
      if (total > 0) authorizedProgressText = `${answered}/${total} terjawab`;
      scoreText = Number(res.nilai).toFixed(2);
    }

    participants.push({
      rowKey: `${assignment.id_penugasan}:${sa.id_siswa}`,
      attempt_id: att?.id ?? null,
      id_siswa: sa.id_siswa,
      nis: st.nis,
      nama: st.nama,
      kelas: st.kelas,
      paket_id: assignment.paket_id,
      nama_paket: assignment.nama_paket,
      mapel: assignment.mapel,
      status,
      started_at_wib: formatWibTime(att?.started_at),
      submitted_at_wib: formatWibTime(res?.waktu_selesai ?? att?.submitted_at),
      authorized_progress_text: authorizedProgressText,
      score_text: scoreText,
      practiceWarningCount: warnHistory.length,
      warningHistory: warnHistory,
    });
  }

  return {
    participants,
    fetchedAtWib: formatWibTime(new Date().toISOString()) ?? '',
  };
}

export async function issueProctorTokenRpc(
  accessToken: string,
  args: { attemptId: string; purpose: 'REENTRY' | 'VIOLATION'; ttlMinutes?: number; reasonCode?: string | null; reasonNote?: string | null }
): Promise<IssueProctorTokenRpcResponse> {
  const cleanCode = args.reasonCode?.trim();
  const cleanNote = args.reasonNote?.trim();
  return callInsforgeRpc<IssueProctorTokenRpcResponse>('rpc_issue_proctor_token', accessToken, {
    p_attempt_id: args.attemptId,
    p_purpose: args.purpose,
    p_ttl_minutes: args.ttlMinutes ?? 10,
    ...(cleanCode ? { p_reason_code: cleanCode } : {}),
    ...(cleanNote ? { p_reason_note: cleanNote } : {}),
  });
}

export async function resetParticipantAttemptRpc(
  accessToken: string,
  args: { attemptId: string; reason?: string }
): Promise<ResetParticipantAttemptRpcResponse> {
  return callInsforgeRpc<ResetParticipantAttemptRpcResponse>('rpc_reset_participant_attempt', accessToken, {
    p_attempt_id: args.attemptId,
    p_reason: args.reason ?? 'RESET_PENGAWAS',
    p_allow_reset_completed: false,
  });
}

export async function stopParticipantAttemptRpc(
  accessToken: string,
  args: { attemptId: string; reason?: string }
): Promise<StopParticipantAttemptRpcResponse> {
  return callInsforgeRpc<StopParticipantAttemptRpcResponse>('rpc_stop_participant_attempt', accessToken, {
    p_attempt_id: args.attemptId,
    p_reason: args.reason ?? 'DIHENTIKAN_PENGAWAS',
  });
}
