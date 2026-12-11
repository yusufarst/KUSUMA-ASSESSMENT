import {
  validateSaveAnswerBatchEnvelope,
  type ValidatedSaveBatchOutcome,
} from '@/lib/answerAckContract';
import { compareSessionsChronologically } from '@/lib/canonicalSort';
import type { ItemAckEntry, RpcAnswerBatchItem } from '@/lib/examStorage';
import { callInsforgeRpc, queryInsforgeRecords } from '@/lib/insforge';
import { fetchCurrentExamPeriod, filterRowsByCurrentPeriod } from '@/lib/periodScope';
import { updateServerClockAnchor } from '@/lib/serverClock';
import type {
  LiveExamQuestion,
  LiveExamResultItem,
  LiveExamSubmissionResult,
  LiveOfficialAssignment,
  LivePracticePackage,
} from '@/types/domain';

export interface ResolvedStudentSessionToken {
  authorized: boolean;
  period_id: string | null;
  peserta_id: string;
  sesi_id: string;
  kode_sesi: string;
  nama_sesi: string;
  tanggal: string;
  jam_mulai: string;
  jam_selesai: string;
  durasi_menit: number;
  show_score_after_submit: boolean;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  ruang_id: string;
  ruang_nama: string;
  physical_room_id: string | null;
  ruang_fisik_nama: string;
  attempt_id: string | null;
  attempt_status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
  started_at: string | null;
  deadline_at: string | null;
  is_blocked: boolean;
  is_stopped: boolean;
  pending_reason: string | null;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  can_start_now: boolean;
  timing_phase: 'CHECKIN_WAIT' | 'OPEN' | 'RECOVERY_ACTIVE' | 'FINALIZED' | 'OVERLAP_BLOCKED';
  seconds_until_start: number;
  has_overlapping_active_attempt: boolean;
  overlapping_sesi_id: string | null;
  checkin_opens_at: string;
  official_start_at: string;
  official_end_at: string;
  server_now: string;
}

export function resolvedSessionToAssignment(resolved: ResolvedStudentSessionToken): LiveOfficialAssignment {
  return {
    pesertaId: resolved.peserta_id,
    sesiId: resolved.sesi_id,
    kodeSesi: resolved.kode_sesi,
    namaSesi: resolved.nama_sesi,
    tanggal: resolved.tanggal,
    jamMulai: resolved.jam_mulai,
    jamSelesai: resolved.jam_selesai,
    checkinOpensAt: resolved.checkin_opens_at,
    officialStartAt: resolved.official_start_at,
    officialEndAt: resolved.official_end_at,
    paketId: resolved.paket_id,
    namaPaket: resolved.nama_paket,
    mapel: resolved.mapel,
    ruangId: resolved.ruang_id,
    ruangNama: resolved.ruang_nama,
    physicalRoomId: resolved.physical_room_id,
    ruangFisikNama: resolved.ruang_fisik_nama,
    durasiMenit: resolved.durasi_menit,
    showScoreAfterSubmit: resolved.show_score_after_submit,
    attemptId: resolved.attempt_id,
    attemptStatus: resolved.attempt_status,
    startedAt: resolved.started_at,
    deadlineAt: resolved.deadline_at,
    isBlocked: resolved.is_blocked,
    isStopped: resolved.is_stopped,
    pendingReason: resolved.pending_reason,
    violationCount: resolved.violation_count,
    violationTokensUsed: resolved.violation_tokens_used,
    reentryTokensUsed: resolved.reentry_tokens_used,
  };
}

export async function resolveStudentSessionTokenRpc(
  accessToken: string,
  sessionToken: string
): Promise<ResolvedStudentSessionToken> {
  const res = await callInsforgeRpc<ResolvedStudentSessionToken>(
    'rpc_resolve_student_session_token',
    accessToken,
    {
      p_session_token: sessionToken.trim().toUpperCase(),
    }
  );
  if (res?.server_now) {
    updateServerClockAnchor(res.server_now);
  }
  return res;
}

interface RawScheduledOfficialItem {
  peserta_id: string;
  sesi_id: string;
  kode_sesi: string;
  nama_sesi: string;
  tanggal: string;
  jam_mulai: string;
  jam_selesai: string;
  durasi_menit: number;
  session_status: string;
  show_score_after_submit: boolean;
  checkin_opens_at: string;
  official_start_at: string;
  official_end_at: string;
  paket_id: string;
  nama_paket: string;
  mapel: string;
  ruang_id: string;
  ruang_nama: string;
  physical_room_id: string | null;
  ruang_fisik_nama: string;
}

interface RawExamParticipant {
  peserta_id: string;
  sesi_id: string;
  paket_id: string;
  mapel: string;
  ruang_id: string;
  status: string;
  pilihan_status: string;
}

interface RawRoom {
  ruang_id: string;
  nama_ruang: string;
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  status: string;
}

function resolveStudentPhysicalRoomName(room: RawRoom | undefined, ruangId: string): string {
  if (room?.nama_ruang_fisik && room.nama_ruang_fisik.trim() !== '') {
    return room.nama_ruang_fisik.trim();
  }
  const groupName = room?.nama_ruang || ruangId;
  const match = groupName.match(/^(RUANG\s+\d+)[A-Z]$/i);
  if (match?.[1]) return match[1].toUpperCase();
  return groupName;
}

interface RawPracticeAssignment {
  id_penugasan: string;
  id_siswa: string;
  paket_id: string;
  status: string;
}

interface RawQuestionPackage {
  paket_id: string;
  nama_paket: string;
  mapel: string;
  deskripsi: string;
  durasi_menit: number;
  mode_default: string;
  show_score_after_submit: boolean;
  allow_practice_review?: boolean;
  status: string;
}

interface RawSchoolSetting {
  key: string;
  value: string;
}

interface RawExamAttempt {
  id: string;
  attempt_code: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesi_id: string | null;
  paket_id: string;
  id_siswa: string;
  ruang_id: string | null;
  period_id?: string | null;
  started_at: string | null;
  deadline_at: string | null;
  submitted_at: string | null;
  reset_count: number;
  answer_reset_at: string | null;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
}

interface RawViolationState {
  attempt_id: string;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  pending_grace_until: string | null;
  pending_reason: string | null;
  is_blocked: boolean;
  is_stopped: boolean;
}

interface RawExamResult {
  id_hasil: string;
  attempt_id: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  sesi_id: string | null;
  paket_id: string;
  mapel: string;
  period_id?: string | null;
  waktu_mulai: string;
  waktu_selesai: string;
  jumlah_benar: number;
  jumlah_salah: number;
  tidak_dijawab: number;
  nilai: number;
  status: 'SELESAI' | 'DIBERHENTIKAN';
}

export interface StudentDashboardBundle {
  officialAssignments: LiveOfficialAssignment[];
  practicePackages: LivePracticePackage[];
  resultsHistory: LiveExamResultItem[];
  schoolName?: string;
  schoolMotto?: string;
  allowStudentSelfPrintExamCard?: boolean;
  serverNow?: string | null;
}

export async function fetchSelectedOfficialAssignment(
  accessToken: string,
  sesiId: string,
  paketId: string
): Promise<LiveOfficialAssignment | null> {
  const scope = `&sesi_id=eq.${encodeURIComponent(sesiId)}&paket_id=eq.${encodeURIComponent(paketId)}`;
  const [schedule, attempts] = await Promise.all([
    callInsforgeRpc<{ period_id?: string | null; server_now?: string; assignments: RawScheduledOfficialItem[] }>(
      'rpc_get_student_official_schedule', accessToken, {}
    ),
    queryInsforgeRecords<RawExamAttempt>(
      'exam_attempts?select=id,status,started_at,deadline_at,sesi_id,paket_id,period_id&mode=eq.OFFICIAL&order=created_at.desc&limit=1' + scope,
      accessToken
    ),
  ]);
  if (!Array.isArray(schedule?.assignments)) {
    const bundle = await fetchStudentDashboardBundle(accessToken, { officialOnly: true });
    return bundle.officialAssignments.find((a) => a.sesiId === sesiId && a.paketId === paketId) ?? null;
  }
  if (schedule.server_now) updateServerClockAnchor(schedule.server_now);
  const assignment = schedule.assignments.find((row) => row.sesi_id === sesiId && row.paket_id === paketId);
  if (!assignment) return null;
  const attempt = attempts.find((row) => row.sesi_id === sesiId && row.paket_id === paketId &&
    (!schedule.period_id || !row.period_id || row.period_id === schedule.period_id));
  const [violation] = attempt ? await queryInsforgeRecords<RawViolationState>(
    `violation_states?select=attempt_id,violation_count,violation_tokens_used,reentry_tokens_used,pending_reason,is_blocked,is_stopped&attempt_id=eq.${encodeURIComponent(attempt.id)}&limit=1`,
    accessToken
  ) : [];
  return {
    pesertaId: assignment.peserta_id, sesiId: assignment.sesi_id, kodeSesi: assignment.kode_sesi, namaSesi: assignment.nama_sesi,
    tanggal: assignment.tanggal, jamMulai: assignment.jam_mulai, jamSelesai: assignment.jam_selesai,
    checkinOpensAt: assignment.checkin_opens_at, officialStartAt: assignment.official_start_at, officialEndAt: assignment.official_end_at,
    paketId: assignment.paket_id, namaPaket: assignment.nama_paket, mapel: assignment.mapel,
    ruangId: assignment.ruang_id, ruangNama: assignment.ruang_nama, physicalRoomId: assignment.physical_room_id,
    ruangFisikNama: assignment.ruang_fisik_nama, durasiMenit: assignment.durasi_menit, showScoreAfterSubmit: assignment.show_score_after_submit,
    attemptId: attempt?.id ?? null, attemptStatus: attempt?.status ?? 'NOT_STARTED', startedAt: attempt?.started_at ?? null,
    deadlineAt: attempt?.deadline_at ?? null, isBlocked: Boolean(violation?.is_blocked), isStopped: Boolean(violation?.is_stopped),
    pendingReason: violation?.pending_reason ?? null, violationCount: violation?.violation_count ?? 0,
    violationTokensUsed: violation?.violation_tokens_used ?? 0, reentryTokensUsed: violation?.reentry_tokens_used ?? 0,
  };
}

export async function fetchStudentDashboardBundle(
  accessToken: string,
  options?: { officialOnly?: boolean }
): Promise<StudentDashboardBundle> {
  const officialOnly = options?.officialOnly === true;
  const [
    currentPeriod,
    scheduleRpcPayload,
    participants,
    rooms,
    practiceAssigns,
    packages,
    attemptsRaw,
    violationStates,
    resultsRaw,
    schoolSettingsRaw,
  ] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    callInsforgeRpc<{
      period_id?: string | null;
      server_now?: string;
      assignments?: RawScheduledOfficialItem[];
    }>('rpc_get_student_official_schedule', accessToken, {}).catch(() => null),
    queryInsforgeRecords<RawExamParticipant & { period_id?: string | null }>(
      'exam_participants?select=peserta_id,sesi_id,paket_id,mapel,ruang_id,status,pilihan_status,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    queryInsforgeRecords<RawRoom>(
      'rooms?select=ruang_id,nama_ruang,physical_room_id,nama_ruang_fisik,status&archived_at=is.null',
      accessToken
    ),
    officialOnly ? Promise.resolve([]) : queryInsforgeRecords<RawPracticeAssignment>(
      'practice_package_assignments?select=id_penugasan,id_siswa,paket_id,status&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    queryInsforgeRecords<RawQuestionPackage & { period_id?: string | null }>(
      'question_packages?select=paket_id,nama_paket,mapel,deskripsi,durasi_menit,mode_default,show_score_after_submit,allow_practice_review,status,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    queryInsforgeRecords<RawExamAttempt>(
      'exam_attempts?select=id,attempt_code,mode,sesi_id,paket_id,id_siswa,ruang_id,period_id,started_at,deadline_at,submitted_at,reset_count,answer_reset_at,status&order=created_at.desc',
      accessToken
    ),
    queryInsforgeRecords<RawViolationState>(
      'violation_states?select=attempt_id,violation_count,violation_tokens_used,reentry_tokens_used,pending_grace_until,pending_reason,is_blocked,is_stopped',
      accessToken
    ),
    officialOnly ? Promise.resolve([]) : queryInsforgeRecords<RawExamResult>(
      'exam_results?select=id_hasil,attempt_id,mode,sesi_id,paket_id,mapel,period_id,waktu_mulai,waktu_selesai,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,status&archived_at=is.null&order=waktu_selesai.desc',
      accessToken
    ),
    officialOnly ? Promise.resolve([]) : queryInsforgeRecords<RawSchoolSetting>(
      'school_settings?select=key,value&key=in.(school_name,school_motto,allow_student_self_print_exam_card)',
      accessToken
    ).catch(() => [] as RawSchoolSetting[]),
  ]);

  if (scheduleRpcPayload?.server_now) {
    updateServerClockAnchor(scheduleRpcPayload.server_now);
  }

  const activePeriodId = currentPeriod?.period_id ?? scheduleRpcPayload?.period_id ?? null;
  const currentParticipants = filterRowsByCurrentPeriod(participants, activePeriodId, 'ACTIVE_ONLY');
  const currentPackages = filterRowsByCurrentPeriod(packages, activePeriodId, 'ACTIVE_ONLY');
  const attempts = filterRowsByCurrentPeriod(attemptsRaw, activePeriodId, 'ACTIVE_ONLY');
  const results = filterRowsByCurrentPeriod(resultsRaw, activePeriodId, 'ACTIVE_ONLY');

  const roomById = new Map(rooms.map((r) => [r.ruang_id, r]));
  const pkgById = new Map(currentPackages.map((p) => [p.paket_id, p]));
  const vsByAttempt = new Map(violationStates.map((v) => [v.attempt_id, v]));
  const scheduleByPeserta = new Map(
    (Array.isArray(scheduleRpcPayload?.assignments) ? scheduleRpcPayload.assignments : []).map((s) => [
      s.peserta_id,
      s,
    ])
  );

  const officialAssignments: LiveOfficialAssignment[] = currentParticipants
    .filter((ep) => !['NONAKTIF', 'TIDAK', 'FALSE', '0'].includes(String(ep.pilihan_status).trim().toUpperCase()))
    .map((ep) => {
      const sched = scheduleByPeserta.get(ep.peserta_id);
      const pkg = pkgById.get(ep.paket_id);
      const room = roomById.get(ep.ruang_id);
      const attempt = attempts.find(
        (a) => a.mode === 'OFFICIAL' && a.sesi_id === ep.sesi_id && a.paket_id === ep.paket_id
      );
      const vs = attempt ? vsByAttempt.get(attempt.id) : undefined;
      return {
        pesertaId: ep.peserta_id,
        sesiId: ep.sesi_id,
        kodeSesi: sched?.kode_sesi ?? ep.sesi_id,
        namaSesi: sched?.nama_sesi ?? ep.sesi_id,
        tanggal: sched?.tanggal ?? null,
        jamMulai: sched?.jam_mulai ?? null,
        jamSelesai: sched?.jam_selesai ?? null,
        checkinOpensAt: sched?.checkin_opens_at ?? null,
        officialStartAt: sched?.official_start_at ?? null,
        officialEndAt: sched?.official_end_at ?? null,
        paketId: ep.paket_id,
        namaPaket: sched?.nama_paket || pkg?.nama_paket || ep.paket_id,
        mapel: ep.mapel || sched?.mapel || pkg?.mapel || '-',
        ruangId: ep.ruang_id,
        ruangNama: sched?.ruang_nama || room?.nama_ruang || ep.ruang_id,
        physicalRoomId: sched?.physical_room_id ?? room?.physical_room_id ?? null,
        ruangFisikNama: sched?.ruang_fisik_nama || resolveStudentPhysicalRoomName(room, ep.ruang_id),
        durasiMenit: sched?.durasi_menit ?? pkg?.durasi_menit ?? 90,
        showScoreAfterSubmit: Boolean(sched?.show_score_after_submit ?? pkg?.show_score_after_submit),
        attemptId: attempt?.id ?? null,
        attemptStatus: attempt?.status ?? 'NOT_STARTED',
        startedAt: attempt?.started_at ?? null,
        deadlineAt: attempt?.deadline_at ?? null,
        isBlocked: Boolean(vs?.is_blocked),
        isStopped: Boolean(vs?.is_stopped),
        pendingReason: vs?.pending_reason ?? null,
        violationCount: vs?.violation_count ?? 0,
        violationTokensUsed: vs?.violation_tokens_used ?? 0,
        reentryTokensUsed: vs?.reentry_tokens_used ?? 0,
      };
    })
    .sort((a, b) => compareSessionsChronologically(a, b) || a.pesertaId.localeCompare(b.pesertaId, 'id'));

  const practicePackages: LivePracticePackage[] = practiceAssigns
    .map((pa): LivePracticePackage | null => {
      const pkg = pkgById.get(pa.paket_id);
      if (!pkg) return null;
      const openAttempt = attempts.find(
        (a) =>
          a.mode === 'PRACTICE' &&
          a.paket_id === pa.paket_id &&
          (a.status === 'IN_PROGRESS' || a.status === 'NOT_STARTED')
      );
      return {
        paketId: pkg.paket_id,
        namaPaket: pkg.nama_paket,
        mapel: pkg.mapel,
        deskripsi: pkg.deskripsi || 'Latihan mandiri tanpa pemblokiran ujian resmi.',
        durasiMenit: pkg.durasi_menit,
        showScoreAfterSubmit: true,
        activeAttemptId: openAttempt?.id ?? null,
        activeAttemptStatus: openAttempt?.status ?? null,
      };
    })
    .filter((item): item is LivePracticePackage => item !== null);

  const resultsHistory: LiveExamResultItem[] = results.map((r) => {
    const pkg = pkgById.get(r.paket_id);
    return {
      idHasil: r.id_hasil,
      attemptId: r.attempt_id,
      mode: r.mode,
      sesiId: r.sesi_id,
      paketId: r.paket_id,
      namaPaket: pkg?.nama_paket || r.paket_id,
      mapel: r.mapel,
      waktuMulai: r.waktu_mulai,
      waktuSelesai: r.waktu_selesai,
      jumlahBenar: Number(r.jumlah_benar),
      jumlahSalah: Number(r.jumlah_salah),
      tidakDijawab: Number(r.tidak_dijawab),
      nilai: Number(r.nilai),
      status: r.status,
    };
  });

  const settingMap = new Map(
    (Array.isArray(schoolSettingsRaw) ? schoolSettingsRaw : []).map((row) => [row.key, row.value])
  );
  const rawSelfPrint = String(settingMap.get('allow_student_self_print_exam_card') ?? '').trim().toLowerCase();
  const allowStudentSelfPrintExamCard = rawSelfPrint === 'false' || rawSelfPrint === '0' ? false : true;
  const schoolName = settingMap.get('school_name')?.trim() || undefined;
  const schoolMotto = settingMap.get('school_motto')?.trim() || undefined;

  return {
    officialAssignments,
    practicePackages,
    resultsHistory,
    schoolName,
    schoolMotto,
    allowStudentSelfPrintExamCard,
    serverNow: scheduleRpcPayload?.server_now ?? null,
  };
}

export interface StartOfficialExamRpcResponse {
  allowed: boolean;
  reentry_required?: boolean;
  reason?: string;
  attempt_id: string;
  attempt_code?: string;
  mode?: 'OFFICIAL';
  sesi_id?: string;
  nama_sesi?: string;
  paket_id?: string;
  mapel?: string;
  ruang_id?: string;
  durasi_menit?: number;
  question_seed?: string;
  continuity_nonce?: string | null;
  first_login_at?: string | null;
  started_at?: string | null;
  deadline_at?: string | null;
  answer_reset_at?: string | null;
  reset_count?: number;
  status?: string;
  is_blocked?: boolean;
  is_stopped?: boolean;
  pending_reason?: string | null;
  violation_count?: number;
  violation_tokens_used?: number;
  reentry_tokens_used?: number;
  server_now: string;
}

export async function startOfficialExamRpc(
  accessToken: string,
  args: {
    sesiId: string;
    paketId: string;
    sessionToken: string;
    continuityNonce?: string | null;
    identityConfirmed?: boolean;
  }
): Promise<StartOfficialExamRpcResponse> {
  return callInsforgeRpc<StartOfficialExamRpcResponse>('rpc_start_official_exam', accessToken, {
    p_sesi_id: args.sesiId,
    p_paket_id: args.paketId,
    p_session_token: args.sessionToken,
    p_continuity_nonce: args.continuityNonce ?? null,
    ...(args.identityConfirmed !== undefined ? { p_identity_confirmed: Boolean(args.identityConfirmed) } : {}),
  });
}

export async function resumeOfficialExamRpc(
  accessToken: string,
  args: {
    sesiId: string;
    paketId: string;
    continuityNonce: string;
  }
): Promise<StartOfficialExamRpcResponse> {
  return callInsforgeRpc<StartOfficialExamRpcResponse>('rpc_resume_official_exam', accessToken, {
    p_sesi_id: args.sesiId,
    p_paket_id: args.paketId,
    p_continuity_nonce: args.continuityNonce,
  });
}

export interface StartPracticeExamRpcResponse {
  allowed: boolean;
  attempt_id: string;
  attempt_code: string;
  mode: 'PRACTICE';
  paket_id: string;
  nama_paket: string;
  mapel: string;
  durasi_menit: number;
  question_seed: string;
  started_at: string;
  deadline_at: string;
  answer_reset_at: string | null;
  server_now: string;
}

export async function startPracticeExamRpc(
  accessToken: string,
  paketId: string
): Promise<StartPracticeExamRpcResponse> {
  return callInsforgeRpc<StartPracticeExamRpcResponse>('rpc_start_practice_exam', accessToken, {
    p_paket_id: paketId,
  });
}

export interface AttemptQuestionsRpcResponse {
  attempt_id: string;
  mode: 'OFFICIAL' | 'PRACTICE';
  paket_id: string;
  started_at: string | null;
  deadline_at: string | null;
  answer_reset_at: string | null;
  reset_count: number;
  presentation_version?: number;
  server_now: string;
  questions: LiveExamQuestion[];
  saved_answers: Array<{
    id_soal: string;
    answer_json: unknown;
    legacy_answer: string;
    is_doubt: boolean;
    revision: number;
    updated_at: string;
  }>;
}

const inFlightExamReads = new Map<string, Promise<unknown>>();

function coalesceExamRead<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlightExamReads.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const pending = fn().finally(() => {
    if (inFlightExamReads.get(key) === pending) {
      inFlightExamReads.delete(key);
    }
  });
  inFlightExamReads.set(key, pending);
  return pending;
}

export async function getAttemptQuestionsRpc(
  accessToken: string,
  attemptId: string
): Promise<AttemptQuestionsRpcResponse> {
  return coalesceExamRead(`questions:${attemptId}:${accessToken}`, () =>
    callInsforgeRpc<AttemptQuestionsRpcResponse>('rpc_get_attempt_questions', accessToken, {
      p_attempt_id: attemptId,
    })
  );
}

export interface SaveAnswerBatchRpcResponse {
  saved: boolean;
  reason?: string;
  error_code?: string;
  op_id?: string;
  replayed_op?: boolean;
  status?: string;
  upserted_count?: number;
  idempotent_replays?: number;
  stale_rejected?: number;
  highest_revision?: number;
  reset_count?: number;
  writer_lease_epoch?: number;
  active_writer_lease_epoch?: number;
  item_acks?: ItemAckEntry[];
  accepted_items?: Array<{ id_soal: string; revision: number }>;
  replayed_items?: Array<{ id_soal: string; revision: number }>;
  stale_items?: Array<{ id_soal: string; revision: number; server_revision?: number }>;
  answer_reset_at?: string | null;
  deadline_at?: string | null;
  pending_grace_until?: string | null;
  is_blocked?: boolean;
  is_stopped?: boolean;
  server_now: string;
}

export interface SaveAnswerBatchValidatedResponse extends SaveAnswerBatchRpcResponse {
  validation: ValidatedSaveBatchOutcome;
}

function generateSaveOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) =>
    c === 'x' ? hex() : ((parseInt(hex(), 16) & 0x3) | 0x8).toString(16)
  );
}

export async function saveAnswerBatchRpc(
  accessToken: string,
  args: {
    attemptId: string;
    mode?: 'OFFICIAL' | 'PRACTICE';
    answers: RpcAnswerBatchItem[];
    heartbeat?: boolean;
    keepalive?: boolean;
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    operationId?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<SaveAnswerBatchValidatedResponse> {
  const effectiveOpId = args.operationId?.trim() || generateSaveOperationId();
  const expectedResetCount = args.expectedResetCount ?? 0;
  const expectedAnswerResetAt = args.expectedAnswerResetAt ?? null;
  const expectedWriterLeaseEpoch = args.writerLeaseEpoch ?? 0;

  const raw = await callInsforgeRpc<SaveAnswerBatchRpcResponse>(
    'rpc_save_answer_batch',
    accessToken,
    {
      p_attempt_id: args.attemptId,
      p_answers: args.answers,
      p_heartbeat: args.heartbeat ?? true,
      ...(args.expectedResetCount !== undefined ? { p_expected_reset_count: args.expectedResetCount } : {}),
      ...(args.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: args.expectedAnswerResetAt } : {}),
      ...(args.continuityNonce ? { p_continuity_nonce: args.continuityNonce } : {}),
      p_operation_id: effectiveOpId,
      ...(args.writerLeaseEpoch !== undefined && args.writerLeaseEpoch > 0
        ? { p_writer_lease_epoch: args.writerLeaseEpoch }
        : {}),
    },
    args.keepalive ? { keepalive: true } : undefined
  );

  const validation = validateSaveAnswerBatchEnvelope(raw, {
    attemptId: args.attemptId,
    mode: args.mode ?? 'OFFICIAL',
    sentItems: args.answers,
    expectedOperationId: effectiveOpId,
    expectedResetCount,
    expectedAnswerResetAt,
    expectedWriterLeaseEpoch,
    heartbeat: args.heartbeat ?? true,
  });

  return {
    ...(raw && typeof raw === 'object' ? raw : ({ saved: false, server_now: '' } as SaveAnswerBatchRpcResponse)),
    validation,
  };
}

export interface ClaimExamWriterLeaseRpcResponse {
  claimed: boolean;
  writer_lease_epoch?: number;
  writer_lease_expires_at?: string | null;
  reason?: string;
  server_now: string;
}

export async function claimExamWriterLeaseRpc(
  accessToken: string,
  args: {
    attemptId: string;
    tabId: string;
    continuityNonce: string;
    expectedResetCount: number;
    expectedAnswerResetAt?: string | null;
    forceTakeover?: boolean;
    deviceId?: string | null;
  }
): Promise<ClaimExamWriterLeaseRpcResponse> {
  return callInsforgeRpc<ClaimExamWriterLeaseRpcResponse>('rpc_claim_exam_writer_lease', accessToken, {
    p_attempt_id: args.attemptId,
    p_tab_id: args.tabId,
    p_continuity_nonce: args.continuityNonce,
    p_expected_reset_count: args.expectedResetCount,
    p_expected_answer_reset_at: args.expectedAnswerResetAt ?? null,
    p_force_takeover: Boolean(args.forceTakeover),
    ...(args.deviceId ? { p_device_id: args.deviceId } : {}),
  });
}

export interface RecordExamIntegrityEventRpcResponse {
  recorded: boolean;
  error_code?: string;
  action?: string;
  violation_count?: number;
  is_blocked?: boolean;
  is_stopped?: boolean;
  pending_grace_until?: string | null;
  server_now: string;
}

export async function recordExamIntegrityEventRpc(
  accessToken: string,
  args: {
    attemptId: string;
    eventUuid: string;
    eventCategory: string;
    signalCode: string;
    clientType?: string;
    deviceId?: string | null;
    signals?: Record<string, unknown>;
    graceSeconds?: number;
    finalAnswers?: RpcAnswerBatchItem[];
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    operationId?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<RecordExamIntegrityEventRpcResponse> {
  return callInsforgeRpc<RecordExamIntegrityEventRpcResponse>('rpc_record_exam_integrity_event', accessToken, {
    p_attempt_id: args.attemptId,
    p_event_uuid: args.eventUuid,
    p_event_category: args.eventCategory,
    p_signal_code: args.signalCode,
    ...(args.clientType ? { p_client_type: args.clientType } : {}),
    ...(args.deviceId ? { p_device_id: args.deviceId } : {}),
    ...(args.signals ? { p_signals: args.signals } : {}),
    ...(args.graceSeconds !== undefined ? { p_grace_seconds: args.graceSeconds } : {}),
    ...(args.finalAnswers ? { p_final_answers: args.finalAnswers } : {}),
    ...(args.expectedResetCount !== undefined ? { p_expected_reset_count: args.expectedResetCount } : {}),
    ...(args.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: args.expectedAnswerResetAt } : {}),
    ...(args.continuityNonce ? { p_continuity_nonce: args.continuityNonce } : {}),
    ...(args.operationId ? { p_operation_id: args.operationId } : {}),
    ...(args.writerLeaseEpoch !== undefined && args.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: args.writerLeaseEpoch } : {}),
  });
}

export interface AttemptStateRpcResponse {
  attempt_id: string;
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
  continuity_nonce?: string | null;
  active_writer_lease_epoch?: number;
  participant_watermark_code?: string | null;
  server_now: string;
  violation_state: {
    violation_count: number;
    violation_tokens_used: number;
    reentry_tokens_used: number;
    has_active_token: boolean;
    token_purpose: 'VIOLATION' | 'REENTRY' | null;
    token_expires_at: string | null;
    pending_grace_until: string | null;
    pending_reason: string | null;
    active_incident_id?: string | null;
    active_incident_expires_at?: string | null;
    active_incident_release_margin_until?: string | null;
    is_blocked: boolean;
    is_stopped: boolean;
    last_heartbeat_at: string | null;
    last_violation_reason: string | null;
  };
}

export async function getAttemptStateRpc(
  accessToken: string,
  attemptId: string
): Promise<AttemptStateRpcResponse> {
  return coalesceExamRead(`state:${attemptId}:${accessToken}`, () =>
    callInsforgeRpc<AttemptStateRpcResponse>('rpc_get_attempt_state', accessToken, {
      p_attempt_id: attemptId,
    })
  );
}

export interface ReportViolationPendingRpcResponse {
  pending: boolean;
  mode?: 'OFFICIAL' | 'PRACTICE';
  blocked?: boolean;
  logged?: boolean;
  not_started?: boolean;
  already_finalized?: boolean;
  already_blocked?: boolean;
  is_blocked?: boolean;
  pending_reason?: string | null;
  pending_grace_until?: string | null;
  incident_id?: string | null;
  release_margin_until?: string | null;
  violation_count?: number;
  server_now: string;
}

export async function reportViolationPendingRpc(
  accessToken: string,
  args: {
    attemptId: string;
    reason: string;
    graceSeconds?: number;
    incidentId?: string | null;
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<ReportViolationPendingRpcResponse> {
  return callInsforgeRpc<ReportViolationPendingRpcResponse>('rpc_report_violation_pending', accessToken, {
    p_attempt_id: args.attemptId,
    p_reason: args.reason,
    p_grace_seconds: args.graceSeconds ?? 25,
    ...(args.incidentId ? { p_event_uuid: args.incidentId } : {}),
    ...(args.expectedResetCount !== undefined ? { p_expected_reset_count: args.expectedResetCount } : {}),
    ...(args.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: args.expectedAnswerResetAt } : {}),
    ...(args.continuityNonce ? { p_continuity_nonce: args.continuityNonce } : {}),
    ...(args.writerLeaseEpoch !== undefined && args.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: args.writerLeaseEpoch } : {}),
  });
}

export interface ReleaseViolationGraceRpcResponse {
  released: boolean;
  expired?: boolean;
  is_blocked?: boolean;
  is_stopped?: boolean;
  pending_grace_until?: string | null;
  violation_count: number;
  server_now: string;
}

export async function releaseViolationGraceRpc(
  accessToken: string,
  attemptId: string,
  options?: {
    incidentId?: string | null;
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<ReleaseViolationGraceRpcResponse> {
  return callInsforgeRpc<ReleaseViolationGraceRpcResponse>('rpc_release_violation_grace', accessToken, {
    p_attempt_id: attemptId,
    ...(options?.incidentId ? { p_incident_id: options.incidentId } : {}),
    ...(options?.expectedResetCount !== undefined ? { p_expected_reset_count: options.expectedResetCount } : {}),
    ...(options?.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: options.expectedAnswerResetAt } : {}),
    ...(options?.continuityNonce ? { p_continuity_nonce: options.continuityNonce } : {}),
    ...(options?.writerLeaseEpoch !== undefined && options.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: options.writerLeaseEpoch } : {}),
  });
}

export interface FinalizeViolationGraceRpcResponse {
  action:
    | 'NOT_STARTED'
    | 'ALREADY_FINALIZED'
    | 'BLOCKED_NEED_TOKEN'
    | 'PRACTICE_NO_BLOCK'
    | 'AUTO_SUBMITTED_STOPPED';
  duplicate_while_blocked?: boolean;
  merged_answers?: number;
  status?: string;
  violation_count?: number;
  violation_tokens_used?: number;
  max_violation_tokens?: number;
  is_blocked?: boolean;
  is_stopped?: boolean;
  pending_reason?: string | null;
  result?: LiveExamSubmissionResult;
  server_now: string;
}

export async function finalizeViolationGraceRpc(
  accessToken: string,
  args: {
    attemptId: string;
    reason?: string;
    finalAnswers: RpcAnswerBatchItem[];
    incidentId?: string | null;
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<FinalizeViolationGraceRpcResponse> {
  return callInsforgeRpc<FinalizeViolationGraceRpcResponse>('rpc_finalize_violation_grace', accessToken, {
    p_attempt_id: args.attemptId,
    p_reason: args.reason ?? null,
    p_final_answers: args.finalAnswers,
    ...(args.incidentId ? { p_incident_id: args.incidentId } : {}),
    ...(args.expectedResetCount !== undefined ? { p_expected_reset_count: args.expectedResetCount } : {}),
    ...(args.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: args.expectedAnswerResetAt } : {}),
    ...(args.continuityNonce ? { p_continuity_nonce: args.continuityNonce } : {}),
    ...(args.writerLeaseEpoch !== undefined && args.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: args.writerLeaseEpoch } : {}),
  });
}

export interface RedeemProctorTokenRpcResponse {
  redeemed: boolean;
  purpose: 'VIOLATION' | 'REENTRY';
  attempt_id: string;
  continuity_nonce: string;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  server_now: string;
}

export async function redeemProctorTokenRpc(
  accessToken: string,
  args: {
    attemptId: string;
    tokenCode: string;
    newContinuityNonce?: string | null;
  }
): Promise<RedeemProctorTokenRpcResponse> {
  return callInsforgeRpc<RedeemProctorTokenRpcResponse>('rpc_redeem_proctor_token', accessToken, {
    p_attempt_id: args.attemptId,
    p_token_code: args.tokenCode.trim(),
    p_new_continuity_nonce: args.newContinuityNonce ?? null,
  });
}

export function requireSubmissionReceipt(result: LiveExamSubmissionResult | null, attemptId: string): LiveExamSubmissionResult {
  const isConfirmed =
    Boolean(result) &&
    result!.attempt_id === attemptId &&
    (result!.status === 'SELESAI' || result!.status === 'DIBERHENTIKAN') &&
    (result!.submitted === true || Boolean((result as { duplicate?: boolean }).duplicate));
  if (!isConfirmed || !result) {
    throw new Error('Pengumpulan belum dikonfirmasi. Periksa koneksi lalu coba kembali.');
  }
  return result;
}

export async function submitExamAttemptRpc(
  accessToken: string,
  args: {
    attemptId: string;
    finalAnswers: RpcAnswerBatchItem[];
    status?: 'SELESAI' | 'DIBERHENTIKAN';
    expectedResetCount?: number;
    expectedAnswerResetAt?: string | null;
    continuityNonce?: string | null;
    operationId?: string | null;
    writerLeaseEpoch?: number;
  }
): Promise<LiveExamSubmissionResult> {
  const receipt = await callInsforgeRpc<LiveExamSubmissionResult>('rpc_submit_exam_attempt', accessToken, {
    p_attempt_id: args.attemptId,
    p_final_answers: args.finalAnswers,
    p_status: args.status ?? 'SELESAI',
    ...(args.expectedResetCount !== undefined ? { p_expected_reset_count: args.expectedResetCount } : {}),
    ...(args.expectedAnswerResetAt !== undefined ? { p_expected_answer_reset_at: args.expectedAnswerResetAt } : {}),
    ...(args.continuityNonce ? { p_continuity_nonce: args.continuityNonce } : {}),
    ...(args.operationId ? { p_operation_id: args.operationId } : {}),
    ...(args.writerLeaseEpoch !== undefined && args.writerLeaseEpoch > 0 ? { p_writer_lease_epoch: args.writerLeaseEpoch } : {}),
  });
  return requireSubmissionReceipt(receipt, args.attemptId);
}

export async function syncServerTimeRpc(
  accessToken: string
): Promise<{ server_now: string; epoch_ms: number }> {
  return coalesceExamRead(`time:${accessToken}`, () =>
    callInsforgeRpc<{ server_now: string; epoch_ms: number }>(
      'rpc_get_server_time',
      accessToken,
      {}
    )
  );
}

export interface OutboxDeltaEvent {
  id: number;
  channel_name: string;
  event_name: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface FetchRealtimeEventsRpcResponse {
  channel: string;
  after_id: number;
  events: OutboxDeltaEvent[];
  server_now: string;
  measuredLatencyMs?: number;
}

export async function fetchRealtimeEventsRpc(
  accessToken: string,
  args: {
    channelName: string;
    afterId?: number;
    limit?: number;
  }
): Promise<FetchRealtimeEventsRpcResponse> {
  const startedMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const data = await callInsforgeRpc<FetchRealtimeEventsRpcResponse>(
    'rpc_fetch_realtime_events',
    accessToken,
    {
      p_channel_name: args.channelName,
      p_after_id: Math.max(0, Math.floor(args.afterId ?? 0)),
      p_limit: Math.min(100, Math.max(1, Math.floor(args.limit ?? 50))),
    }
  );
  const finishedMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    ...data,
    measuredLatencyMs: Math.max(0, Math.round(finishedMs - startedMs)),
  };
}
