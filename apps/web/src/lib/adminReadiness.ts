import type { AdminDashboardReadinessSummary, AdminReadinessSummary } from '@/lib/adminApi';
import type { DashboardReadinessReport } from '@/lib/adminReadinessRequests';
import type {
  AuthoritativeGradeReadiness,
  AuthoritativeReadinessIssue,
  AuthoritativeReadinessReport,
} from '@/lib/periodScope';

export type AdminPrepTabId = 'rooms_sessions' | 'participants' | 'proctors';

export interface ReadinessStepView {
  id: 'accounts' | 'packages' | 'rooms' | 'sessions' | 'participants' | 'proctors';
  stepNumber: number;
  title: string;
  metricText: string;
  missingHint: string;
  ready: boolean;
  warning?: string | null;
  actionLabel: string;
  to?: string;
  tabTarget?: AdminPrepTabId;
}

export interface ComputedPrepReadiness {
  steps: ReadinessStepView[];
  completedCount: number;
  totalSteps: number;
  completionPct: number;
  isFullyReady: boolean;
  statusLabel: string;
  summaryText: string;
  nextStep: ReadinessStepView | null;
  capacityWarning: string | null;
  authoritative: AuthoritativeReadinessReport | DashboardReadinessReport | null;
  day1SummaryText: string | null;
  gradeCards: AuthoritativeGradeReadiness[];
  topIssues: AuthoritativeReadinessIssue[];
}

/**
 * Operational readiness evaluator anchored on authoritative expected exam requirements when
 * available (`rpc_admin_exam_readiness`), never rounding incomplete states up to 100%.
 */
export function computeAdminPrepReadiness(
  summary: AdminReadinessSummary | AdminDashboardReadinessSummary | null
): ComputedPrepReadiness {
  if (!summary) {
    return {
      steps: [],
      completedCount: 0,
      totalSteps: 6,
      completionPct: 0,
      isFullyReady: false,
      statusLabel: 'Memeriksa...',
      summaryText: 'Memeriksa status persiapan dari server.',
      nextStep: null,
      capacityWarning: null,
      authoritative: null,
      day1SummaryText: null,
      gradeCards: [],
      topIssues: [],
    };
  }

  const auth = summary.authoritative && summary.authoritative.available ? summary.authoritative : null;
  const legacy = 'activeStudentsCount' in summary ? summary : null;
  const ov = auth?.overall;
  const day1 = auth?.first_day;

  const accountsReady = ov
    ? ov.expected_accounts > 0 && ov.actual_accounts >= ov.expected_accounts
    : !!legacy && legacy.activeStudentsCount > 0 && legacy.activeProctorsCount > 0;
  const packagesReady = ov
    ? ov.expected_packages > 0 && ov.actual_packages >= ov.expected_packages && summary.activeQuestionsCount > 0
    : !!legacy && legacy.activePackagesCount > 0 && legacy.activeQuestionsCount > 0;
  const roomsReady = ov
    ? summary.activeRoomsCount > 0 && summary.totalRoomCapacity > 0 && ov.capacity_violations === 0
    : summary.activeRoomsCount > 0 && summary.totalRoomCapacity > 0;
  const sessionsReady = ov
    ? ov.expected_sessions > 0 && ov.actual_sessions >= ov.expected_sessions
    : !!legacy && legacy.activeSessionsCount > 0;
  const capacityExceeded =
    (ov ? ov.capacity_violations > 0 : false) ||
    (!ov && !!legacy && roomsReady && legacy.activeSessionsCount <= 1 && legacy.activeParticipantsCount > summary.totalRoomCapacity);
  const participantsReady = ov
    ? ov.expected_participants > 0 && ov.actual_participants >= ov.expected_participants
    : !!legacy && legacy.activeParticipantsCount > 0;
  const proctorsReady = ov
    ? ov.expected_proctor_slots > 0 && ov.actual_proctor_slots >= ov.expected_proctor_slots && ov.schedule_conflicts === 0
    : !!legacy && legacy.activeProctorAssignmentsCount > 0;

  const sessionDetail = ov
    ? `${ov.actual_sessions}/${ov.expected_sessions} sesi wajib terjadwal`
    : !sessionsReady || !legacy
      ? 'Belum ada jadwal sesi aktif/draft'
      : legacy.readyActiveSessionsCount > 0
        ? `${legacy.readyActiveSessionsCount} sesi aktif${
            legacy.draftSessionsCount > 0 ? ` · ${legacy.draftSessionsCount} draft` : ''
          }`
        : `${legacy.draftSessionsCount} sesi masih draft`;

  const hasPhysicalArchitecture = typeof ov?.physical_rooms_count === 'number';
  const physicalRoomCount = ov?.physical_rooms_count ?? legacy?.physicalRoomsCount ?? 0;
  const placementGroupCount = ov?.placement_groups_count ?? legacy?.placementGroupsCount ?? summary.activeRoomsCount;
  const effectivePhysicalCapacity = ov?.total_physical_capacity ?? summary.totalRoomCapacity;

  const steps: ReadinessStepView[] = [
    {
      id: 'accounts',
      stepNumber: 1,
      title: 'Akun Sekolah',
      metricText: ov
        ? `${ov.actual_accounts}/${ov.expected_accounts} siswa siap · ${summary.activeStaffCount} staf`
        : `${legacy?.activeStudentsCount ?? 0} siswa · ${legacy?.activeTeachersCount ?? 0} guru · ${legacy?.activeProctorsCount ?? 0} pengawas`,
      missingHint: 'Pastikan data akun siswa dan pengawas aktif tersedia dan aktif.',
      ready: accountsReady,
      actionLabel: 'Kelola Pengguna',
      to: '/admin/pengguna/siswa',
    },
    {
      id: 'packages',
      stepNumber: 2,
      title: 'Paket & Butir Soal',
      metricText: ov
        ? `${ov.actual_packages}/${ov.expected_packages} paket wajib · ${summary.activeQuestionsCount} soal`
        : packagesReady
          ? `${legacy?.activePackagesCount} paket aktif · ${summary.activeQuestionsCount} soal`
          : 'Belum ada paket soal aktif berisi soal',
      missingHint: 'Pastikan seluruh paket wajib tiap jenjang aktif dan memiliki butir soal.',
      ready: packagesReady,
      actionLabel: 'Buka Paket Soal',
      to: '/admin/paket-soal',
    },
    {
      id: 'rooms',
      stepNumber: 3,
      title: 'Ruang Fisik & Kelompok',
      metricText: roomsReady
        ? ov
          ? hasPhysicalArchitecture
            ? `${physicalRoomCount} ruang fisik (${placementGroupCount} kelompok) · kapasitas fisik ${effectivePhysicalCapacity} kursi${typeof ov.peak_concurrent_required_seats === 'number' ? ` (puncak serentak ${ov.peak_concurrent_required_seats})` : ''}`
            : `${summary.activeRoomsCount} ruang · kapasitas fisik ${effectivePhysicalCapacity} kursi${typeof ov.peak_concurrent_required_seats === 'number' ? ` (puncak serentak ${ov.peak_concurrent_required_seats})` : ''}`
          : `${summary.activeRoomsCount} ruang · ${effectivePhysicalCapacity} kursi`
        : summary.activeRoomsCount > 0
          ? `${ov?.capacity_violations ?? 0} slot melebihi kapasitas fisik`
          : 'Belum ada ruang ujian aktif',
      missingHint: 'Tambahkan ruang ujian dan pastikan kapasitas fisik cukup untuk kebutuhan tiap sesi.',
      ready: roomsReady,
      actionLabel: 'Atur Ruang',
      to: '/admin/ruang',
      tabTarget: 'rooms_sessions',
    },
    {
      id: 'sessions',
      stepNumber: 4,
      title: 'Jadwal Sesi',
      metricText: sessionDetail,
      missingHint: 'Jadwalkan seluruh sesi ujian dan konfigurasi kode masuk siswa.',
      ready: sessionsReady,
      warning:
        !ov && sessionsReady && legacy?.readyActiveSessionsCount === 0
          ? 'Sesi masih berstatus Draft — aktifkan menjelang ujian.'
          : null,
      actionLabel: 'Atur Sesi',
      to: '/admin/sesi',
      tabTarget: 'rooms_sessions',
    },
    {
      id: 'participants',
      stepNumber: 5,
      title: 'Penempatan Peserta',
      metricText: ov
        ? `${ov.actual_participants}/${ov.expected_participants} penempatan lintas sesi · ${ov.unique_students_placed ?? ov.actual_accounts} siswa${typeof ov.rombel_count === 'number' ? ` (${ov.rombel_count} rombel)` : ''} · Hari 1: ${day1?.actual_participants ?? 0}/${day1?.expected_participants ?? 0}`
        : participantsReady
          ? `${legacy?.activeParticipantsCount} penempatan peserta`
          : 'Belum ada peserta ditempatkan',
      missingHint: 'Lengkapi penempatan peserta pada setiap rombel, sesi, paket soal, dan kelompok.',
      ready: participantsReady,
      warning: capacityExceeded
        ? ov
          ? `Terdapat ${ov.capacity_violations} pelanggaran kapasitas fisik atau alokasi kursi per sesi-ruang.`
          : `Jumlah penempatan (${legacy?.activeParticipantsCount}) melebihi total kursi aktif (${summary.totalRoomCapacity}).`
        : null,
      actionLabel: 'Atur Peserta',
      to: '/admin/peserta',
      tabTarget: 'participants',
    },
    {
      id: 'proctors',
      stepNumber: 6,
      title: 'Pengawas Ruang Fisik',
      metricText: ov
        ? hasPhysicalArchitecture
          ? `${ov.actual_proctor_slots}/${ov.expected_proctor_slots} slot ruang fisik terawasi${typeof ov.unused_physical_room_slots === 'number' && ov.unused_physical_room_slots > 0 ? ` (${ov.unused_physical_room_slots} slot khusus nonaktif)` : ''}`
          : `${ov.actual_proctor_slots}/${ov.expected_proctor_slots} slot ruang-sesi wajib`
        : proctorsReady
          ? `${legacy?.activeProctorAssignmentsCount} penugasan pengawas aktif`
          : 'Belum ada pengawas ditugaskan ke ruang',
      missingHint: 'Tugaskan pengawas ke tiap ruang fisik terisi per tanggal dan sesi.',
      ready: proctorsReady,
      actionLabel: 'Tugaskan Pengawas',
      to: '/admin/penugasan-pengawas',
      tabTarget: 'proctors',
    },
  ];

  const completedCount = steps.filter((s) => s.ready).length;
  const totalSteps = steps.length;
  const completionPct = ov
    ? ov.completion_pct
    : Math.min(99, Math.round((completedCount / totalSteps) * 100));
  // SL6 F10: without the authoritative server report, local counts can never claim full readiness (NOT VERIFIED).
  const fallbackFullReady = completedCount === totalSteps && !capacityExceeded;
  const isFullyReady = ov ? ov.is_fully_ready : false;
  const resolvedPct = ov ? ov.completion_pct : Math.min(99, completionPct);
  const nextStep = steps.find((s) => !s.ready) ?? null;

  const statusLabel = ov
    ? isFullyReady
      ? 'Siap Ujian'
      : ov.status === 'BLOCKED'
        ? `Diblokir (${ov.blocker_count} masalah)`
        : ov.status === 'NOT_VERIFIED'
          ? 'Belum Terverifikasi'
          : `${completedCount}/${totalSteps} Langkah Siap`
    : fallbackFullReady
      ? 'Belum Terverifikasi Server'
      : `${completedCount}/${totalSteps} Langkah Siap · Belum Terverifikasi Server`;

  const topIssues = (auth?.issues ?? []).slice(0, 8);
  const day1SummaryText = day1
    ? `Hari Pertama (${day1.exam_date ?? '-'}): ${day1.actual_participants}/${day1.expected_participants} penempatan (${day1.completion_pct}%) · ${day1.actual_proctor_slots}/${day1.expected_proctor_slots} ${hasPhysicalArchitecture ? 'slot ruang fisik terawasi' : 'pengawas'}${day1.blocker_count > 0 ? ` · ${day1.blocker_count} perlu dilengkapi` : ''}`
    : null;

  return {
    steps,
    completedCount,
    totalSteps,
    completionPct: resolvedPct,
    isFullyReady,
    statusLabel,
    summaryText: ov
      ? isFullyReady
        ? `Seluruh kebutuhan resmi periode ${auth?.period?.nama_periode ?? ''} (${ov.actual_participants}/${ov.expected_participants} penempatan) terverifikasi 100% siap.`
        : topIssues[0]
          ? `${ov.blocker_count} kebutuhan wajib belum lengkap. Prioritas: ${topIssues[0].message_id}`
          : `${ov.actual_participants}/${ov.expected_participants} penempatan terisi.`
      : isFullyReady
        ? 'Seluruh prasyarat ujian terisi dan siap dipantau saat pelaksanaan.'
        : nextStep
          ? `Langkah berikutnya: ${nextStep.title} — ${nextStep.missingHint}`
          : `${completedCount} dari ${totalSteps} langkah terisi.`,
    nextStep,
    capacityWarning: capacityExceeded
      ? ov
        ? `Perhatian: ditemukan ${ov.capacity_violations} slot ruang melebihi kapasitas maksimal.`
        : `Perhatian: ${legacy?.activeParticipantsCount} penempatan melebihi ${summary.totalRoomCapacity} kursi aktif.`
      : null,
    authoritative: auth,
    day1SummaryText,
    gradeCards: legacy?.authoritative?.by_grade ?? [],
    topIssues,
  };
}

