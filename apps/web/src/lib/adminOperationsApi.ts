import {
  compareGroupRoomsNumerically,
  comparePhysicalRoomsNumerically,
  compareSessionsChronologically,
  compareStudentsCanonically,
} from '@/lib/canonicalSort';
import { yieldToMainThread } from '@/lib/excelSecurity';
import {
  InsforgeApiError,
  callInsforgeRpc,
  fetchAllInsforgeRecords,
  queryInsforgeRecords,
} from '@/lib/insforge';
import {
  deriveLiveProctorParticipantStatus,
  formatWibTime,
  type IssueProctorTokenRpcResponse,
  type LiveViolationLogEntry,
  type ResetParticipantAttemptRpcResponse,
  type StopParticipantAttemptRpcResponse,
} from '@/lib/proctorApi';
import { fetchCurrentExamPeriod, filterRowsByCurrentPeriod } from '@/lib/periodScope';
import type {
  ExportableExamResultRow,
  ExportableViolationLogRow,
} from '@/lib/adminExcelExport';
import type { ProctorParticipantStatus } from '@/types/domain';

export interface CrossRoomSessionMeta {
  sesi_id: string;
  nama_sesi: string;
  tanggal: string;
  jam_mulai: string;
  jam_selesai: string;
  durasi_menit: number;
  status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI';
  period_id?: string | null;
  archived_at?: string | null;
}

export interface CrossRoomMeta {
  ruang_id: string;
  nama_ruang: string;
  kapasitas: number;
  status: 'AKTIF' | 'NONAKTIF';
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  group_slot?: string | null;
  period_id?: string | null;
  archived_at?: string | null;
}

export interface CrossPhysicalRoomMeta {
  physical_room_id: string;
  room_number: number;
  kode_ruang_fisik: string;
  nama_ruang_fisik: string;
  kapasitas_fisik: number;
  group_a_ruang_id: string | null;
  group_b_ruang_id: string | null;
  status: 'AKTIF' | 'NONAKTIF';
  period_id?: string | null;
  archived_at?: string | null;
}

export interface LiveAdminMonitoringParticipantRow {
  rowKey: string;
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
  nama_sesi: string;
  ruang_id: string;
  nama_ruang: string;
  physical_room_id?: string | null;
  nama_ruang_fisik?: string | null;
  status: ProctorParticipantStatus;
  attempt_raw_status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
  is_completed_selesai: boolean;
  violation_count: number;
  violation_tokens_used: number;
  reentry_tokens_used: number;
  pending_reason: string | null;
  started_at_wib: string | null;
  submitted_at_wib: string | null;
  last_activity_wib: string | null;
  last_activity_event: string | null;
  result_score_text: string | null;
  violationHistory: LiveViolationLogEntry[];
}

export interface CrossRoomMonitoringSummary {
  total: number;
  inProgress: number;
  needsHelp: number;
  notStarted: number;
  completed: number;
  stopped: number;
  totalViolations: number;
}

export interface ParticipantAuditTrailPayload {
  violations: Array<{
    id_pelanggaran: string;
    waktuWib: string;
    jenis: string;
    tingkat: string;
    keterangan: string;
    tindakan: string;
    actor_role: string;
  }>;
  activities: Array<{
    id: string;
    waktuWib: string;
    aktivitas: string;
    keterangan: string;
  }>;
}

export interface OfficialPrintBundle {
  schoolSettings: Record<string, string>;
  sessions: CrossRoomSessionMeta[];
  physicalRooms: CrossPhysicalRoomMeta[];
  rooms: CrossRoomMeta[];
  students: Array<{
    id_siswa: string;
    nis: string;
    nama: string;
    kelas: string;
    username: string;
    credential_state: string;
    status: 'AKTIF' | 'NONAKTIF';
  }>;
  proctors: Array<{
    id_pengawas: string;
    nama: string;
    username: string;
    credential_state: string;
    status: 'AKTIF' | 'NONAKTIF';
  }>;
  participants: Array<{
    peserta_id: string;
    sesi_id: string;
    id_siswa: string;
    paket_id: string;
    mapel: string;
    ruang_id: string;
    status: string;
  }>;
  proctorAssignments: Array<{
    id_penugasan: string;
    sesi_id: string;
    id_pengawas: string;
    ruang_id: string;
    status: string;
  }>;
  attempts: Array<{
    id: string;
    sesi_id: string | null;
    paket_id: string;
    id_siswa: string;
    ruang_id: string | null;
    status: string;
    started_at: string | null;
    submitted_at: string | null;
  }>;
  violationStates: Array<{
    attempt_id: string;
    violation_count: number;
    is_blocked: boolean;
    is_stopped: boolean;
  }>;
  violationLogs: ExportableViolationLogRow[];
  results: ExportableExamResultRow[];
}

export async function fetchAdminCrossRoomMonitoring(
  accessToken: string,
  filters: { sesiId?: string; ruangId?: string } = {}
): Promise<{
  sessions: CrossRoomSessionMeta[];
  rooms: CrossRoomMeta[];
  participants: LiveAdminMonitoringParticipantRow[];
  summary: CrossRoomMonitoringSummary;
  fetchedAtWib: string;
}> {
  const sesiFilter = filters.sesiId && filters.sesiId !== 'ALL' ? `&sesi_id=eq.${encodeURIComponent(filters.sesiId)}` : '';
  const ruangFilter =
    filters.ruangId && filters.ruangId !== 'ALL' ? `&ruang_id=eq.${encodeURIComponent(filters.ruangId)}` : '';

  const [
    currentPeriod,
    sessionsRaw,
    roomsRaw,
    rawParticipants,
    students,
    packages,
    attemptsRaw,
    violationStates,
    violationLogsRaw,
    activityLogs,
    resultsRaw,
  ] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    fetchAllInsforgeRecords<CrossRoomSessionMeta>(
      'exam_sessions?select=sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,status,period_id&archived_at=is.null&order=tanggal.asc,jam_mulai.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<CrossRoomMeta>(
      'rooms?select=ruang_id,nama_ruang,kapasitas,status,physical_room_id,nama_ruang_fisik,group_slot,period_id&archived_at=is.null&order=ruang_id.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<{
      peserta_id: string;
      sesi_id: string;
      id_siswa: string;
      paket_id: string;
      mapel: string;
      ruang_id: string;
      status: string;
      period_id?: string | null;
    }>(
      `exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,status,period_id&status=eq.AKTIF&archived_at=is.null${sesiFilter}${ruangFilter}`,
      accessToken
    ),
    fetchAllInsforgeRecords<{ id_siswa: string; nis: string | null; nama: string; kelas: string }>(
      'students?select=id_siswa,nis,nama,kelas',
      accessToken
    ),
    fetchAllInsforgeRecords<{ paket_id: string; nama_paket: string; period_id?: string | null }>(
      'question_packages?select=paket_id,nama_paket,period_id&archived_at=is.null',
      accessToken
    ),
    fetchAllInsforgeRecords<{
      id: string;
      sesi_id: string | null;
      paket_id: string;
      id_siswa: string;
      ruang_id: string | null;
      period_id?: string | null;
      status: 'NOT_STARTED' | 'IN_PROGRESS' | 'SUBMITTED' | 'STOPPED' | 'TIMED_OUT';
      started_at: string | null;
      submitted_at: string | null;
    }>(
      `exam_attempts?select=id,sesi_id,paket_id,id_siswa,ruang_id,period_id,status,started_at,submitted_at&mode=eq.OFFICIAL${sesiFilter}${ruangFilter}`,
      accessToken
    ),
    fetchAllInsforgeRecords<{
      attempt_id: string;
      violation_count: number;
      violation_tokens_used: number;
      reentry_tokens_used: number;
      pending_reason: string | null;
      pending_grace_until: string | null;
      is_blocked: boolean;
      is_stopped: boolean;
      last_heartbeat_at: string | null;
    }>(
      'violation_states?select=attempt_id,violation_count,violation_tokens_used,reentry_tokens_used,pending_reason,pending_grace_until,is_blocked,is_stopped,last_heartbeat_at',
      accessToken
    ),
    fetchAllInsforgeRecords<{
      id_pelanggaran: string;
      attempt_id: string | null;
      sesi_id: string | null;
      id_siswa: string;
      paket_id: string;
      period_id?: string | null;
      jenis: string;
      tingkat: string;
      keterangan: string;
      tindakan: string;
      created_at: string;
    }>(
      `violation_logs?select=id_pelanggaran,attempt_id,sesi_id,id_siswa,paket_id,period_id,jenis,tingkat,keterangan,tindakan,created_at${sesiFilter}${ruangFilter}&order=created_at.desc`,
      accessToken
    ),
    queryInsforgeRecords<{
      attempt_id: string | null;
      sesi_id: string | null;
      id_siswa: string | null;
      paket_id: string | null;
      aktivitas: string;
      created_at: string;
    }>(
      `activity_logs?select=attempt_id,sesi_id,id_siswa,paket_id,aktivitas,created_at${sesiFilter ? `&${sesiFilter.slice(1)}` : ''}&order=created_at.desc&limit=1000`,
      accessToken
    ),
    fetchAllInsforgeRecords<{
      attempt_id: string;
      jumlah_benar: number;
      jumlah_salah: number;
      tidak_dijawab: number;
      nilai: number;
      period_id?: string | null;
      status: 'SELESAI' | 'DIBERHENTIKAN';
    }>(
      `exam_results?select=attempt_id,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,period_id,status&mode=eq.OFFICIAL&archived_at=is.null${sesiFilter}${ruangFilter}`,
      accessToken
    ),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const sessions = filterRowsByCurrentPeriod(sessionsRaw, activePeriodId, 'ACTIVE_ONLY').sort(
    compareSessionsChronologically
  );
  const rooms = [...roomsRaw].sort(compareGroupRoomsNumerically);
  const currentParticipants = filterRowsByCurrentPeriod(rawParticipants, activePeriodId, 'ACTIVE_ONLY');
  const attempts = filterRowsByCurrentPeriod(attemptsRaw, activePeriodId, 'ACTIVE_ONLY');
  const violationLogs = filterRowsByCurrentPeriod(violationLogsRaw, activePeriodId, 'ACTIVE_ONLY');
  const results = filterRowsByCurrentPeriod(resultsRaw, activePeriodId, 'ACTIVE_ONLY');

  const sessionMap = new Map(sessions.map((s) => [s.sesi_id, s]));
  const roomMap = new Map(rooms.map((r) => [r.ruang_id, r]));
  const studentMap = new Map(students.map((s) => [s.id_siswa, s]));
  const pkgMap = new Map(
    filterRowsByCurrentPeriod(packages, activePeriodId, 'ACTIVE_ONLY').map((p) => [p.paket_id, p])
  );
  const vsMap = new Map(violationStates.map((v) => [v.attempt_id, v]));
  const resMap = new Map(results.map((r) => [r.attempt_id, r]));

  const attemptByTuple = new Map<string, (typeof attempts)[number]>();
  for (const at of attempts) {
    attemptByTuple.set(`${at.sesi_id ?? ''}::${at.id_siswa}::${at.paket_id}`, at);
  }

  const latestActivityByKey = new Map<string, { aktivitas: string; created_at: string }>();
  for (const act of activityLogs) {
    if (act.attempt_id && !latestActivityByKey.has(act.attempt_id)) {
      latestActivityByKey.set(act.attempt_id, { aktivitas: act.aktivitas, created_at: act.created_at });
    }
    if (act.sesi_id && act.id_siswa && act.paket_id) {
      const tupleKey = `${act.sesi_id}::${act.id_siswa}::${act.paket_id}`;
      if (!latestActivityByKey.has(tupleKey)) {
        latestActivityByKey.set(tupleKey, { aktivitas: act.aktivitas, created_at: act.created_at });
      }
    }
  }

  const logsByKey = new Map<string, LiveViolationLogEntry[]>();
  for (const log of violationLogs) {
    const entry: LiveViolationLogEntry = {
      id_pelanggaran: log.id_pelanggaran,
      waktuWib: formatWibTime(log.created_at) ?? log.created_at,
      jenisLabel: log.keterangan || log.jenis,
      tindakanLabel: log.tindakan || log.tingkat,
      tingkat: log.tingkat,
    };
    const keys = [
      log.attempt_id,
      log.sesi_id ? `${log.sesi_id}::${log.id_siswa}::${log.paket_id}` : null,
    ].filter(Boolean) as string[];
    for (const k of keys) {
      const arr = logsByKey.get(k) ?? [];
      if (arr.length < 12) arr.push(entry);
      logsByKey.set(k, arr);
    }
  }

  const priorityRank: Record<ProctorParticipantStatus, number> = {
    BLOCKED_VIOLATION: 0,
    GRACE_25S: 1,
    NEED_REENTRY_CODE: 2,
    IN_PROGRESS: 3,
    NOT_STARTED: 4,
    STOPPED: 5,
    SUBMITTED: 6,
  };

  const rows: LiveAdminMonitoringParticipantRow[] = currentParticipants.map((ep) => {
    const st = studentMap.get(ep.id_siswa);
    const ses = sessionMap.get(ep.sesi_id);
    const rm = roomMap.get(ep.ruang_id);
    const pkg = pkgMap.get(ep.paket_id);
    const att = attemptByTuple.get(`${ep.sesi_id}::${ep.id_siswa}::${ep.paket_id}`) ?? null;
    const vs = att ? vsMap.get(att.id) ?? null : null;
    const res = att ? resMap.get(att.id) ?? null : null;

    const status = deriveLiveProctorParticipantStatus(att, vs);
    const tupleKey = `${ep.sesi_id}::${ep.id_siswa}::${ep.paket_id}`;
    const vHist =
      (att ? logsByKey.get(att.id) : undefined) ??
      logsByKey.get(tupleKey) ??
      [];
    const lastAct =
      (att ? latestActivityByKey.get(att.id) : undefined) ??
      latestActivityByKey.get(tupleKey);

    const heartbeatTs = vs?.last_heartbeat_at ?? null;
    const bestTs =
      heartbeatTs && lastAct?.created_at
        ? heartbeatTs > lastAct.created_at
          ? heartbeatTs
          : lastAct.created_at
        : heartbeatTs || lastAct?.created_at || null;

    return {
      rowKey: ep.peserta_id,
      attempt_id: att?.id ?? null,
      peserta_id: ep.peserta_id,
      id_siswa: ep.id_siswa,
      nis: st?.nis ?? '-',
      nama: st?.nama ?? ep.id_siswa,
      kelas: st?.kelas ?? '-',
      paket_id: ep.paket_id,
      nama_paket: pkg?.nama_paket ?? ep.paket_id,
      mapel: ep.mapel,
      sesi_id: ep.sesi_id,
      nama_sesi: ses?.nama_sesi ?? ep.sesi_id,
      ruang_id: ep.ruang_id,
      nama_ruang: rm?.nama_ruang ?? ep.ruang_id,
      physical_room_id: rm?.physical_room_id ?? null,
      nama_ruang_fisik: rm?.nama_ruang_fisik ?? null,
      status,
      attempt_raw_status: att?.status ?? 'NOT_STARTED',
      is_completed_selesai: Boolean(res?.status === 'SELESAI' || att?.status === 'SUBMITTED' || att?.status === 'TIMED_OUT'),
      violation_count: vs?.violation_count ?? 0,
      violation_tokens_used: vs?.violation_tokens_used ?? 0,
      reentry_tokens_used: vs?.reentry_tokens_used ?? 0,
      pending_reason: vs?.pending_reason ?? null,
      started_at_wib: formatWibTime(att?.started_at),
      submitted_at_wib: formatWibTime(att?.submitted_at),
      last_activity_wib: formatWibTime(bestTs),
      last_activity_event: lastAct?.aktivitas ?? (heartbeatTs ? 'HEARTBEAT' : null),
      result_score_text: res ? `Nilai ${Number(res.nilai).toFixed(2)} (${res.jumlah_benar}B/${res.jumlah_salah}S/${res.tidak_dijawab}K)` : null,
      violationHistory: vHist,
    };
  });

  rows.sort(
    (a, b) =>
      priorityRank[a.status] - priorityRank[b.status] ||
      compareGroupRoomsNumerically(a, b) ||
      compareStudentsCanonically(a, b)
  );

  const summary: CrossRoomMonitoringSummary = {
    total: rows.length,
    inProgress: rows.filter((r) => r.status === 'IN_PROGRESS').length,
    needsHelp: rows.filter((r) =>
      ['BLOCKED_VIOLATION', 'GRACE_25S', 'NEED_REENTRY_CODE'].includes(r.status)
    ).length,
    notStarted: rows.filter((r) => r.status === 'NOT_STARTED').length,
    completed: rows.filter((r) => r.status === 'SUBMITTED').length,
    stopped: rows.filter((r) => r.status === 'STOPPED').length,
    totalViolations: rows.reduce((sum, r) => sum + r.violation_count, 0),
  };

  return {
    sessions,
    rooms,
    participants: rows,
    summary,
    fetchedAtWib: formatWibTime(new Date().toISOString()) ?? '',
  };
}

export async function fetchParticipantAuditTrail(
  accessToken: string,
  params: { idSiswa: string; sesiId: string; paketId: string }
): Promise<ParticipantAuditTrailPayload> {
  const [vLogs, aLogs] = await Promise.all([
    queryInsforgeRecords<{
      id_pelanggaran: string;
      jenis: string;
      tingkat: string;
      keterangan: string;
      tindakan: string;
      actor_role: string;
      created_at: string;
    }>(
      `violation_logs?select=id_pelanggaran,jenis,tingkat,keterangan,tindakan,actor_role,created_at&id_siswa=eq.${encodeURIComponent(params.idSiswa)}&sesi_id=eq.${encodeURIComponent(params.sesiId)}&paket_id=eq.${encodeURIComponent(params.paketId)}&order=created_at.desc&limit=50`,
      accessToken
    ),
    queryInsforgeRecords<{
      id: string;
      aktivitas: string;
      keterangan: string;
      created_at: string;
    }>(
      `activity_logs?select=id,aktivitas,keterangan,created_at&id_siswa=eq.${encodeURIComponent(params.idSiswa)}&sesi_id=eq.${encodeURIComponent(params.sesiId)}&paket_id=eq.${encodeURIComponent(params.paketId)}&order=created_at.desc&limit=50`,
      accessToken
    ),
  ]);

  return {
    violations: vLogs.map((v) => ({
      ...v,
      waktuWib: formatWibTime(v.created_at) ?? v.created_at,
    })),
    activities: aLogs.map((a) => ({
      ...a,
      waktuWib: formatWibTime(a.created_at) ?? a.created_at,
    })),
  };
}

export async function adminIssueParticipantToken(
  accessToken: string,
  args: { attemptId: string; purpose: 'REENTRY' | 'VIOLATION'; reasonCode?: string | null; reasonNote?: string | null }
): Promise<IssueProctorTokenRpcResponse> {
  const cleanCode = args.reasonCode?.trim();
  const cleanNote = args.reasonNote?.trim();
  return callInsforgeRpc<IssueProctorTokenRpcResponse>('rpc_issue_proctor_token', accessToken, {
    p_attempt_id: args.attemptId,
    p_purpose: args.purpose,
    p_ttl_minutes: 10,
    ...(cleanCode ? { p_reason_code: cleanCode } : {}),
    ...(cleanNote ? { p_reason_note: cleanNote } : {}),
  });
}

export async function adminResetParticipantsBatch(
  accessToken: string,
  items: Array<{ attemptId: string; nama: string }>,
  options: { reason: string; allowResetCompleted: boolean }
): Promise<{
  succeeded: Array<{ attemptId: string; nama: string; response: ResetParticipantAttemptRpcResponse }>;
  failed: Array<{ attemptId: string; nama: string; message: string }>;
}> {
  const succeeded: Array<{ attemptId: string; nama: string; response: ResetParticipantAttemptRpcResponse }> = [];
  const failed: Array<{ attemptId: string; nama: string; message: string }> = [];

  for (const item of items) {
    await yieldToMainThread();
    try {
      const response = await callInsforgeRpc<ResetParticipantAttemptRpcResponse>(
        'rpc_reset_participant_attempt',
        accessToken,
        {
          p_attempt_id: item.attemptId,
          p_reason: options.reason || 'RESET_ADMIN',
          p_allow_reset_completed: options.allowResetCompleted,
        }
      );
      succeeded.push({ ...item, response });
    } catch (err) {
      failed.push({
        ...item,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
  }

  return { succeeded, failed };
}

export async function adminStopParticipantsBatch(
  accessToken: string,
  items: Array<{ attemptId: string; nama: string }>,
  options: { reason: string }
): Promise<{
  succeeded: Array<{ attemptId: string; nama: string; response: StopParticipantAttemptRpcResponse }>;
  failed: Array<{ attemptId: string; nama: string; message: string }>;
}> {
  const succeeded: Array<{ attemptId: string; nama: string; response: StopParticipantAttemptRpcResponse }> = [];
  const failed: Array<{ attemptId: string; nama: string; message: string }> = [];

  for (const item of items) {
    await yieldToMainThread();
    try {
      const response = await callInsforgeRpc<StopParticipantAttemptRpcResponse>(
        'rpc_stop_participant_attempt',
        accessToken,
        {
          p_attempt_id: item.attemptId,
          p_reason: options.reason || 'DIHENTIKAN_ADMIN',
        }
      );
      succeeded.push({ ...item, response });
    } catch (err) {
      failed.push({
        ...item,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
  }

  return { succeeded, failed };
}

export async function fetchAdminOfficialPrintBundle(
  accessToken: string
): Promise<OfficialPrintBundle> {
  const [
    currentPeriod,
    settingsRows,
    sessionsRaw,
    physicalRoomsRaw,
    rooms,
    students,
    proctors,
    participantsRaw,
    proctorAssignmentsRaw,
    attemptsRaw,
    violationStates,
    violationLogsRaw,
    resultsRaw,
  ] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    queryInsforgeRecords<{ key: string; value: string }>(
      'school_settings?select=key,value&key=in.(nama_sekolah,npsn,alamat,tahun,kepala,nip_kepala,waka,nip_waka)',
      accessToken
    ),
    fetchAllInsforgeRecords<CrossRoomSessionMeta>(
      'exam_sessions?select=sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,status,period_id&archived_at=is.null&order=tanggal.asc,jam_mulai.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<CrossPhysicalRoomMeta>(
      'physical_rooms?select=physical_room_id,room_number,kode_ruang_fisik,nama_ruang_fisik,kapasitas_fisik,group_a_ruang_id,group_b_ruang_id,status,period_id&archived_at=is.null&order=room_number.asc',
      accessToken
    ).catch(() => [] as CrossPhysicalRoomMeta[]),
    fetchAllInsforgeRecords<CrossRoomMeta>(
      'rooms?select=ruang_id,nama_ruang,kapasitas,status,physical_room_id,nama_ruang_fisik,group_slot,period_id&archived_at=is.null&order=ruang_id.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['students'][number]>(
      'students?select=id_siswa,nis,nama,kelas,username,credential_state,status&order=kelas.asc,nama.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['proctors'][number]>(
      'proctors?select=id_pengawas,nama,username,credential_state,status&order=nama.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['participants'][number] & { period_id?: string | null }>(
      'exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,status,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['proctorAssignments'][number] & { period_id?: string | null }>(
      'proctor_session_assignments?select=id_penugasan,sesi_id,id_pengawas,ruang_id,status,period_id&status=eq.AKTIF&archived_at=is.null',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['attempts'][number] & { period_id?: string | null }>(
      'exam_attempts?select=id,sesi_id,paket_id,id_siswa,ruang_id,status,started_at,submitted_at,period_id&mode=eq.OFFICIAL',
      accessToken
    ),
    fetchAllInsforgeRecords<OfficialPrintBundle['violationStates'][number]>(
      'violation_states?select=attempt_id,violation_count,is_blocked,is_stopped',
      accessToken
    ),
    fetchAllInsforgeRecords<ExportableViolationLogRow>(
      'violation_logs?select=id_pelanggaran,created_at,sesi_id,paket_id,id_siswa,nama,kelas,mapel,ruang_id,jenis,tingkat,keterangan,tindakan,period_id&order=created_at.desc',
      accessToken
    ),
    fetchAllInsforgeRecords<ExportableExamResultRow>(
      'exam_results?select=id_hasil,attempt_id,mode,sesi_id,paket_id,id_siswa,nis,nama,kelas,mapel,ruang_id,waktu_mulai,waktu_selesai,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,status,period_id&mode=eq.OFFICIAL&archived_at=is.null',
      accessToken
    ),
  ]);

  const activePeriodId = currentPeriod?.period_id ?? null;
  const sessions = filterRowsByCurrentPeriod(sessionsRaw, activePeriodId, 'ACTIVE_ONLY').sort(
    compareSessionsChronologically
  );
  const physicalRooms = filterRowsByCurrentPeriod(physicalRoomsRaw, activePeriodId, 'ACTIVE_ONLY').sort(
    comparePhysicalRoomsNumerically
  );
  const sortedRooms = [...rooms].sort(compareGroupRoomsNumerically);
  const sortedStudents = [...students].sort(compareStudentsCanonically);
  const participants = filterRowsByCurrentPeriod(participantsRaw, activePeriodId, 'ACTIVE_ONLY');
  const proctorAssignments = filterRowsByCurrentPeriod(proctorAssignmentsRaw, activePeriodId, 'ACTIVE_ONLY');
  const attempts = filterRowsByCurrentPeriod(attemptsRaw, activePeriodId, 'ACTIVE_ONLY');
  const violationLogs = filterRowsByCurrentPeriod(violationLogsRaw, activePeriodId, 'ACTIVE_ONLY');
  const results = filterRowsByCurrentPeriod(resultsRaw, activePeriodId, 'ACTIVE_ONLY');

  const schoolSettings: Record<string, string> = {};
  for (const s of settingsRows) {
    schoolSettings[s.key] = s.value;
  }

  return {
    schoolSettings,
    sessions,
    physicalRooms,
    rooms: sortedRooms,
    students: sortedStudents,
    proctors,
    participants,
    proctorAssignments,
    attempts,
    violationStates,
    violationLogs,
    results,
  };
}

export async function fetchAdminResultsDashboardData(accessToken: string): Promise<{
  results: ExportableExamResultRow[];
  violations: ExportableViolationLogRow[];
  sessions: CrossRoomSessionMeta[];
  rooms: CrossRoomMeta[];
  packages: Array<{ paket_id: string; nama_paket: string; mapel: string; period_id?: string | null; archived_at?: string | null }>;
  currentPeriodId: string | null;
  currentPeriodLabel: string | null;
}> {
  const [currentPeriod, results, violations, sessions, rooms, packages] = await Promise.all([
    fetchCurrentExamPeriod(accessToken),
    fetchAllInsforgeRecords<ExportableExamResultRow>(
      'exam_results?select=id_hasil,attempt_id,mode,sesi_id,paket_id,id_siswa,nis,nama,kelas,mapel,ruang_id,waktu_mulai,waktu_selesai,jumlah_benar,jumlah_salah,tidak_dijawab,nilai,status,period_id&archived_at=is.null&order=waktu_selesai.desc',
      accessToken
    ),
    fetchAllInsforgeRecords<ExportableViolationLogRow>(
      'violation_logs?select=id_pelanggaran,created_at,sesi_id,paket_id,id_siswa,nama,kelas,mapel,ruang_id,jenis,tingkat,keterangan,tindakan,period_id&order=created_at.desc',
      accessToken
    ),
    fetchAllInsforgeRecords<CrossRoomSessionMeta>(
      'exam_sessions?select=sesi_id,nama_sesi,tanggal,jam_mulai,jam_selesai,durasi_menit,status,period_id,archived_at&order=tanggal.desc',
      accessToken
    ),
    fetchAllInsforgeRecords<CrossRoomMeta>(
      'rooms?select=ruang_id,nama_ruang,kapasitas,status,physical_room_id,nama_ruang_fisik,group_slot,period_id,archived_at&order=ruang_id.asc',
      accessToken
    ),
    fetchAllInsforgeRecords<{
      paket_id: string;
      nama_paket: string;
      mapel: string;
      period_id?: string | null;
      archived_at?: string | null;
    }>(
      'question_packages?select=paket_id,nama_paket,mapel,period_id,archived_at&order=paket_id.asc',
      accessToken
    ),
  ]);

  return {
    results,
    violations,
    sessions: [...sessions].sort(compareSessionsChronologically),
    rooms: [...rooms].sort(compareGroupRoomsNumerically),
    packages,
    currentPeriodId: currentPeriod?.period_id ?? null,
    currentPeriodLabel: currentPeriod?.nama_periode ?? null,
  };
}
