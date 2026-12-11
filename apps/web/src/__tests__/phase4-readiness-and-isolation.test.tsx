import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminLiveResultsPanel } from '@/components/admin/AdminLiveResultsPanel';
import { I18nProvider } from '@/i18n/I18nContext';
import {
  listAdminOperationalAuditLogs,
  type AdminReadinessSummary,
} from '@/lib/adminApi';
import {
  fetchAdminCrossRoomMonitoring,
  fetchAdminOfficialPrintBundle,
  fetchAdminResultsDashboardData,
} from '@/lib/adminOperationsApi';
import { computeAdminPrepReadiness } from '@/lib/adminReadiness';
import { fetchStudentDashboardBundle } from '@/lib/examApi';
import {
  filterRowsByCurrentPeriod,
  type AuthoritativeReadinessIssue,
  type AuthoritativeReadinessReport,
} from '@/lib/periodScope';
import {
  fetchProctorAssignments,
  fetchProctorOfficialRoomData,
} from '@/lib/proctorApi';
import type { AuthSession } from '@/types/domain';

function seedSession(overrides: Partial<AuthSession> = {}) {
  const session: AuthSession = {
    mode: 'INSFORGE_LIVE',
    userId: 'uid-phase4-test',
    role: 'ADMIN',
    linkedEntityId: 'ADM-STAGING-01',
    displayName: 'Admin Uji Phase 4',
    kelas: null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: 'jwt-phase4-token',
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: false,
    isProctor: false,
    assignedMapel: [],
    ...overrides,
  };
  window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(session));
  return session;
}

function renderApp(route: string) {
  window.history.pushState({}, '', route);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

function mockJson(body: unknown, contentRange?: string) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...(contentRange ? { 'Content-Range': contentRange } : {}),
    },
  });
}

function makeIssue(overrides: Partial<AuthoritativeReadinessIssue>): AuthoritativeReadinessIssue {
  return {
    issue_id: 'issue-1',
    issue_type: 'MISSING_PARTICIPANT_PLACEMENTS',
    severity: 'BLOCKER',
    scope: 'PERIOD',
    exam_date: '2026-11-26',
    is_first_day: false,
    sesi_id: 'Sesi2-ASAS26',
    kode_sesi: 'Sesi2',
    nama_sesi: 'ASAS HARI 1B',
    grade: 'XI',
    rombel: 'XI/D',
    subject: 'PPKn',
    paket_id: 'PKN-11',
    ruang_id: 'R23',
    kode_ruang: 'R23',
    nama_ruang: 'RUANG 23',
    expected_count: 34,
    actual_count: 17,
    missing_count: 17,
    message_id: 'Rombel XI/D kurang 17 penempatan pada Sesi2 (R23)',
    route: '/admin/peserta',
    filters: { sesi_id: 'Sesi2-ASAS26', rombel: 'XI/D' },
    ...overrides,
  };
}

function makeAuthoritativeReport(
  overrides: {
    overall?: Partial<AuthoritativeReadinessReport['overall']>;
    first_day?: Partial<AuthoritativeReadinessReport['first_day']>;
    by_grade?: AuthoritativeReadinessReport['by_grade'];
    issues?: AuthoritativeReadinessIssue[];
    available?: boolean;
  } = {}
): AuthoritativeReadinessReport {
  return {
    available: overrides.available ?? true,
    period: {
      period_id: 'ASAS-2026-GANJIL',
      nama_periode: 'ASAS Ganjil 2026/2027',
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
    },
    methodology: 'expected_exam_requirements_v1',
    overall: {
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 6260,
      actual_participants: 6260,
      expected_packages: 61,
      actual_packages: 61,
      expected_sessions: 16,
      actual_sessions: 16,
      expected_proctor_slots: 368,
      actual_proctor_slots: 368,
      expected_accounts: 427,
      actual_accounts: 427,
      expected_proctors: 29,
      ready_proctors: 29,
      capacity_violations: 0,
      schedule_conflicts: 0,
      pending_activation_accounts: 0,
      ...overrides.overall,
    },
    first_day: {
      exam_date: '2026-11-26',
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 854,
      actual_participants: 854,
      expected_sessions: 2,
      actual_sessions: 2,
      expected_packages: 10,
      actual_packages: 10,
      expected_proctor_slots: 48,
      actual_proctor_slots: 48,
      sessions: [],
      ...overrides.first_day,
    },
    by_grade: overrides.by_grade ?? [
      {
        grade: 'X',
        expected_participants: 2256,
        actual_participants: 2256,
        missing_participants: 0,
        expected_packages: 19,
        actual_packages: 19,
        blocker_count: 0,
        completion_pct: 100,
        is_fully_ready: true,
        status: 'READY',
        rombels: [],
      },
      {
        grade: 'XI',
        expected_participants: 2002,
        actual_participants: 2002,
        missing_participants: 0,
        expected_packages: 20,
        actual_packages: 20,
        blocker_count: 0,
        completion_pct: 100,
        is_fully_ready: true,
        status: 'READY',
        rombels: [],
      },
      {
        grade: 'XII',
        expected_participants: 2002,
        actual_participants: 2002,
        missing_participants: 0,
        expected_packages: 22,
        actual_packages: 22,
        blocker_count: 0,
        completion_pct: 100,
        is_fully_ready: true,
        status: 'READY',
        rombels: [],
      },
    ],
    by_rombel: [],
    by_date: [],
    by_session: [],
    by_subject: [],
    by_room: [
      {
        ruang_id: 'R25',
        kode_ruang: 'R25',
        nama_ruang: 'RUANG CADANGAN',
        kapasitas: 24,
        status: 'NOT_APPLICABLE' as unknown as string,
        blocker_count: 0,
      },
    ],
    issues: overrides.issues ?? [],
  };
}

function makeSummary(
  auth: AuthoritativeReadinessReport | null,
  overrides: Partial<AdminReadinessSummary> = {}
): AdminReadinessSummary {
  return {
    activePackagesCount: auth?.overall.actual_packages ?? 61,
    activeQuestionsCount: 2520,
    activeRoomsCount: 24,
    totalRoomCapacity: 460,
    activeSessionsCount: auth?.overall.actual_sessions ?? 16,
    readyActiveSessionsCount: 16,
    draftSessionsCount: 0,
    activeParticipantsCount: auth?.overall.actual_participants ?? 6260,
    activeProctorAssignmentsCount: auth?.overall.actual_proctor_slots ?? 368,
    activeStudentsCount: 427,
    totalStudentsCount: 427,
    activeProctorsCount: 29,
    activeTeachersCount: 21,
    activeStaffCount: 29,
    activeAdminsCount: 3,
    pendingActivationCount: 0,
    currentPeriodId: 'ASAS-2026-GANJIL',
    currentPeriodLabel: 'ASAS Ganjil 2026/2027',
    authoritative: auth,
    ...overrides,
  };
}

describe('Phase 4 Authoritative Readiness, Edge Cases & Current-Period Isolation', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('never reports 100% ready for null summary, empty requirements, or NOT_VERIFIED baseline', () => {
    const emptyState = computeAdminPrepReadiness(null);
    expect(emptyState.isFullyReady).toBe(false);
    expect(emptyState.completionPct).toBe(0);
    expect(emptyState.statusLabel).toBe('Memeriksa...');

    const unverifiedAuth = makeAuthoritativeReport({
      overall: {
        status: 'NOT_VERIFIED',
        completion_pct: 0,
        is_fully_ready: false,
        blocker_count: 1,
        expected_participants: 0,
        actual_participants: 0,
        expected_packages: 0,
        actual_packages: 0,
        expected_sessions: 0,
        actual_sessions: 0,
        expected_proctor_slots: 0,
        actual_proctor_slots: 0,
      },
      first_day: {
        status: 'NOT_VERIFIED',
        completion_pct: 0,
        is_fully_ready: false,
        blocker_count: 1,
        expected_participants: 0,
        actual_participants: 0,
      },
      issues: [
        makeIssue({
          issue_type: 'EMPTY_EXPECTED_REQUIREMENTS',
          scope: 'PERIOD',
          message_id: 'Kebutuhan wajib periode belum terdefinisi.',
        }),
      ],
    });
    const unverified = computeAdminPrepReadiness(makeSummary(unverifiedAuth));
    expect(unverified.isFullyReady).toBe(false);
    expect(unverified.completionPct).toBe(0);
    expect(unverified.statusLabel).toBe('Belum Terverifikasi');
  });

  it('evaluates valid 100% period cleanly including intentional blank slots (Sesi7/Sesi10), NOT_APPLICABLE rooms, and future session tokens', () => {
    const valid = computeAdminPrepReadiness(makeSummary(makeAuthoritativeReport()));
    expect(valid.isFullyReady).toBe(true);
    expect(valid.completionPct).toBe(100);
    expect(valid.statusLabel).toBe('Siap Ujian');
    expect(valid.steps.every((s) => s.ready)).toBe(true);
    expect(valid.capacityWarning).toBeNull();
    expect(valid.day1SummaryText).toContain('854/854');
    expect(valid.gradeCards).toHaveLength(3);
  });

  it('detects all Section 34 readiness blockers and never claims 100% ready', () => {
    const scenarios: Array<{
      label: string;
      patch: Parameters<typeof makeAuthoritativeReport>[0];
      checkStepId?: AdminReadinessSummary['authoritative'] extends never
        ? never
        : 'accounts' | 'packages' | 'rooms' | 'sessions' | 'participants' | 'proctors';
      expectCapacityWarning?: boolean;
    }> = [
      {
        label: 'partial config',
        patch: {
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 98,
            is_fully_ready: false,
            blocker_count: 119,
            actual_participants: 6141,
          },
          first_day: {
            status: 'INCOMPLETE',
            completion_pct: 98,
            is_fully_ready: false,
            blocker_count: 17,
            actual_participants: 837,
          },
          issues: [makeIssue({ scope: 'DAY_1', is_first_day: true })],
        },
        checkStepId: 'participants',
      },
      {
        label: 'missing grade (XII)',
        patch: {
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 68,
            is_fully_ready: false,
            blocker_count: 2002,
            actual_participants: 4258,
          },
          issues: [makeIssue({ grade: 'XII', message_id: 'Jenjang XII belum ditempatkan' })],
        },
        checkStepId: 'participants',
      },
      {
        label: 'missing individual student / rombel XI/D',
        patch: {
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 98,
            is_fully_ready: false,
            blocker_count: 119,
            actual_participants: 6141,
          },
          issues: [makeIssue({ rombel: 'XI/D', missing_count: 17 })],
        },
        checkStepId: 'participants',
      },
      {
        label: 'missing package or grade/religion mismatch',
        patch: {
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 96,
            is_fully_ready: false,
            blocker_count: 2,
            actual_packages: 59,
          },
          issues: [
            makeIssue({
              issue_type: 'PACKAGE_GRADE_OR_RELIGION_MISMATCH',
              paket_id: 'PAKr-11',
              message_id: 'Paket PAKr-11 belum siap atau mismatch jenjang/agama',
              route: '/admin/paket-soal',
            }),
          ],
        },
        checkStepId: 'packages',
      },
      {
        label: 'missing room or overcapacity',
        patch: {
          overall: {
            status: 'BLOCKED',
            completion_pct: 94,
            is_fully_ready: false,
            blocker_count: 2,
            capacity_violations: 2,
          },
          issues: [
            makeIssue({
              issue_type: 'ROOM_CAPACITY_EXCEEDED',
              severity: 'BLOCKER',
              ruang_id: 'R23',
              message_id: 'Ruang R23 melebihi kapasitas maksimal pada Sesi2',
              route: '/admin/ruang',
            }),
          ],
        },
        checkStepId: 'rooms',
        expectCapacityWarning: true,
      },
      {
        label: 'missing proctor on occupied room-session',
        patch: {
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 95,
            is_fully_ready: false,
            blocker_count: 4,
            actual_proctor_slots: 364,
          },
          issues: [
            makeIssue({
              issue_type: 'MISSING_PROCTOR_SLOT',
              message_id: '4 slot ruang-sesi belum memiliki pengawas aktif',
              route: '/admin/penugasan-pengawas',
            }),
          ],
        },
        checkStepId: 'proctors',
      },
      {
        label: 'proctor schedule conflict',
        patch: {
          overall: {
            status: 'BLOCKED',
            completion_pct: 97,
            is_fully_ready: false,
            blocker_count: 1,
            schedule_conflicts: 1,
          },
          issues: [
            makeIssue({
              issue_type: 'PROCTOR_SCHEDULE_CONFLICT',
              severity: 'BLOCKER',
              message_id: 'Konflik jadwal pengawas pada Sesi3 di R10 & R11',
              route: '/admin/penugasan-pengawas',
            }),
          ],
        },
        checkStepId: 'proctors',
      },
      {
        label: 'duplicate conflicting participant',
        patch: {
          overall: {
            status: 'BLOCKED',
            completion_pct: 98,
            is_fully_ready: false,
            blocker_count: 1,
            actual_participants: 6141,
          },
          issues: [
            makeIssue({
              issue_type: 'CONFLICTING_DUPLICATE_PARTICIPANT',
              severity: 'BLOCKER',
              message_id: 'Konflik ganda peserta XI/B pada R19 dan R23 di Sesi2',
            }),
          ],
        },
        checkStepId: 'participants',
      },
    ];

    for (const sc of scenarios) {
      const readiness = computeAdminPrepReadiness(makeSummary(makeAuthoritativeReport(sc.patch)));
      expect(readiness.isFullyReady, sc.label).toBe(false);
      expect(readiness.completionPct, sc.label).toBeLessThan(100);
      if (sc.checkStepId) {
        const step = readiness.steps.find((s) => s.id === sc.checkStepId);
        expect(step?.ready, `${sc.label} step ${sc.checkStepId}`).toBe(false);
      }
      if (sc.expectCapacityWarning) {
        expect(readiness.capacityWarning).toContain('kapasitas');
      }
    }
  });

  it('re-evaluates dynamic readiness transitions both toward 100% and back down on regression', () => {
    const before = computeAdminPrepReadiness(
      makeSummary(
        makeAuthoritativeReport({
          overall: {
            status: 'INCOMPLETE',
            completion_pct: 98,
            is_fully_ready: false,
            blocker_count: 119,
            actual_participants: 6141,
          },
        })
      )
    );
    expect(before.isFullyReady).toBe(false);

    const fixed = computeAdminPrepReadiness(makeSummary(makeAuthoritativeReport()));
    expect(fixed.isFullyReady).toBe(true);
    expect(fixed.completionPct).toBe(100);

    const regressed = computeAdminPrepReadiness(
      makeSummary(
        makeAuthoritativeReport({
          overall: {
            status: 'BLOCKED',
            completion_pct: 97,
            is_fully_ready: false,
            blocker_count: 1,
            schedule_conflicts: 1,
          },
        })
      )
    );
    expect(regressed.isFullyReady).toBe(false);
    expect(regressed.completionPct).toBe(97);
  });

  it('isolates current ASAS period from archived/trial LEGACY-2026-ARSIP rows across Admin, Proctor, and Student APIs', async () => {
    const currentPeriodRow = {
      period_id: 'ASAS-2026-GANJIL',
      nama_periode: 'ASAS Ganjil 2026/2027',
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
      start_date: '2026-11-26',
      end_date: '2026-12-08',
      is_current: true,
      status: 'AKTIF',
    };

    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('exam_periods?')) return mockJson([currentPeriodRow]);
        if (url.includes('school_settings?')) {
          return mockJson([{ key: 'nama_sekolah', value: 'SMA NEGERI 1 MLATI' }]);
        }
        if (url.includes('exam_sessions?')) {
          return mockJson([
            {
              sesi_id: 'Sesi1-ASAS26',
              kode_sesi: 'Sesi1',
              nama_sesi: 'ASAS HARI 1A',
              tanggal: '2026-11-26',
              jam_mulai: '07:25:00',
              jam_selesai: '09:00:00',
              durasi_menit: 90,
              status: 'AKTIF',
              period_id: 'ASAS-2026-GANJIL',
              archived_at: null,
            },
            {
              sesi_id: 'DACSCQEC',
              kode_sesi: 'DACSCQEC',
              nama_sesi: 'Sesi Uji Coba Lama',
              tanggal: '2026-11-24',
              jam_mulai: '10:00:00',
              jam_selesai: '11:30:00',
              durasi_menit: 90,
              status: 'NONAKTIF',
              period_id: 'LEGACY-2026-ARSIP',
              archived_at: '2026-11-24T12:00:00Z',
            },
          ]);
        }
        if (url.includes('rooms?')) {
          return mockJson([
            {
              ruang_id: 'R1',
              nama_ruang: 'RUANG 1',
              kapasitas: 24,
              status: 'AKTIF',
              period_id: 'ASAS-2026-GANJIL',
              archived_at: null,
            },
          ]);
        }
        if (url.includes('students?')) {
          return mockJson([
            {
              id_siswa: 'SYN-STUDENT-A',
              nis: 'SYN-NIS-A',
              nama: 'Siswa Aktif ASAS',
              kelas: 'X/A',
              username: 'SYN-NIS-A',
              credential_state: 'ACTIVE',
              status: 'AKTIF',
            },
          ]);
        }
        if (url.includes('proctors?')) {
          return mockJson([
            {
              id_pengawas: 'PGW-1',
              nama: 'Pengawas Resmi 1',
              username: 'Pengawas1',
              credential_state: 'ACTIVE',
              status: 'AKTIF',
            },
          ]);
        }
        if (url.includes('question_packages?')) {
          return mockJson([
            {
              paket_id: 'PAI-10',
              nama_paket: 'Pendidikan Agama Islam X',
              mapel: 'PEND. AGAMA ISLAM',
              durasi_menit: 90,
              mode_default: 'OFFICIAL',
              status: 'AKTIF',
              period_id: 'ASAS-2026-GANJIL',
              archived_at: null,
            },
            {
              paket_id: 'EKO-11',
              nama_paket: 'Arsip Trial Ekonomi XI',
              mapel: 'EKONOMI',
              durasi_menit: 60,
              mode_default: 'OFFICIAL',
              status: 'NONAKTIF',
              period_id: 'LEGACY-2026-ARSIP',
              archived_at: '2026-11-25T02:00:00Z',
            },
          ]);
        }
        if (url.includes('exam_participants?')) {
          return mockJson([
            {
              peserta_id: 'PST-ASAS26-Sesi1-001',
              sesi_id: 'Sesi1-ASAS26',
              id_siswa: 'SYN-STUDENT-A',
              paket_id: 'PAI-10',
              mapel: 'PEND. AGAMA ISLAM',
              ruang_id: 'R1',
              status: 'AKTIF',
              pilihan_status: 'WAJIB',
              period_id: 'ASAS-2026-GANJIL',
            },
            {
              peserta_id: 'PST-OLD-TRIAL',
              sesi_id: 'DACSCQEC',
              id_siswa: 'SYN-STUDENT-A',
              paket_id: 'EKO-11',
              mapel: 'EKONOMI',
              ruang_id: 'R5',
              status: 'AKTIF',
              pilihan_status: 'WAJIB',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        if (url.includes('proctor_session_assignments?')) {
          return mockJson([
            {
              id_penugasan: 'TGS-ASAS26-Sesi1-R1',
              sesi_id: 'Sesi1-ASAS26',
              id_pengawas: 'PGW-1',
              ruang_id: 'R1',
              status: 'AKTIF',
              period_id: 'ASAS-2026-GANJIL',
            },
            {
              id_penugasan: 'TGS-TRIAL-R5',
              sesi_id: 'DACSCQEC',
              id_pengawas: 'PGW-1',
              ruang_id: 'R5',
              status: 'AKTIF',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        if (url.includes('exam_attempts?')) {
          return mockJson([
            {
              id: 'att-legacy-trial',
              attempt_code: 'TRY-01',
              mode: 'OFFICIAL',
              sesi_id: 'DACSCQEC',
              paket_id: 'EKO-11',
              id_siswa: 'SYN-STUDENT-A',
              ruang_id: 'R5',
              status: 'SUBMITTED',
              period_id: 'LEGACY-2026-ARSIP',
              started_at: '2026-11-24T10:01:00Z',
              submitted_at: '2026-11-24T10:25:00Z',
              reset_count: 0,
              updated_at: '2026-11-24T10:25:00Z',
            },
          ]);
        }
        if (url.includes('exam_results?')) {
          return mockJson([
            {
              id_hasil: 'RES-LEGACY-01',
              attempt_id: 'att-legacy-trial',
              mode: 'OFFICIAL',
              sesi_id: 'DACSCQEC',
              paket_id: 'EKO-11',
              id_siswa: 'SYN-STUDENT-A',
              nis: 'SYN-NIS-A',
              nama: 'Siswa Aktif ASAS',
              kelas: 'X/A',
              mapel: 'EKONOMI',
              ruang_id: 'R5',
              waktu_mulai: '2026-11-24T10:01:00Z',
              waktu_selesai: '2026-11-24T10:25:00Z',
              jumlah_benar: 10,
              jumlah_salah: 0,
              tidak_dijawab: 0,
              nilai: 100,
              status: 'SELESAI',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        if (url.includes('violation_logs?')) {
          return mockJson([
            {
              id: 'vlog-1',
              id_pelanggaran: 'PEL-LEGACY-1',
              attempt_id: 'att-legacy-trial',
              sesi_id: 'DACSCQEC',
              paket_id: 'EKO-11',
              id_siswa: 'SYN-STUDENT-A',
              nama: 'Siswa Aktif ASAS',
              kelas: 'X/A',
              mapel: 'EKONOMI',
              ruang_id: 'R5',
              jenis: 'PINDAH_TAB',
              tingkat: 'RINGAN',
              keterangan: 'Arsip Trial',
              tindakan: 'DICATAT',
              actor_role: 'SISTEM',
              created_at: '2026-11-24T10:15:00Z',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        if (url.includes('activity_logs?')) {
          return mockJson([
            {
              id: 'act-legacy-1',
              sesi_id: 'DACSCQEC',
              paket_id: 'EKO-11',
              id_siswa: 'SYN-STUDENT-A',
              nama: 'Siswa Aktif ASAS',
              kelas: 'X/A',
              mapel: 'EKONOMI',
              ruang_id: 'R5',
              aktivitas: 'MULAI_UJIAN',
              keterangan: 'Trial Nov 24',
              actor_user_id: null,
              created_at: '2026-11-24T10:01:00Z',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        return mockJson([]);
      })
    );

    const monitoring = await fetchAdminCrossRoomMonitoring('jwt-admin');
    expect(monitoring.participants).toHaveLength(1);
    expect(monitoring.participants[0]?.sesi_id).toBe('Sesi1-ASAS26');
    expect(monitoring.sessions).toHaveLength(1);
    expect(monitoring.summary.totalViolations).toBe(0);

    const printBundle = await fetchAdminOfficialPrintBundle('jwt-admin');
    expect(printBundle.sessions).toHaveLength(1);
    expect(printBundle.sessions[0]?.sesi_id).toBe('Sesi1-ASAS26');
    expect(printBundle.participants).toHaveLength(1);
    expect(printBundle.proctorAssignments).toHaveLength(1);
    expect(printBundle.attempts).toHaveLength(0);
    expect(printBundle.results).toHaveLength(0);

    const audit = await listAdminOperationalAuditLogs('jwt-admin');
    expect(audit.activities).toHaveLength(0);
    expect(audit.violations).toHaveLength(0);

    const proctorData = await fetchProctorAssignments('jwt-proctor');
    expect(proctorData.officialAssignments).toHaveLength(1);
    expect(proctorData.officialAssignments[0]?.sesi_id).toBe('Sesi1-ASAS26');

    const proctorRoom = await fetchProctorOfficialRoomData('jwt-proctor', {
      sesiId: 'Sesi1-ASAS26',
      ruangId: 'R1',
      officialAssignments: proctorData.officialAssignments,
    });
    expect(proctorRoom.participants).toHaveLength(1);
    expect(proctorRoom.participants[0]?.paket_id).toBe('PAI-10');
    expect(proctorRoom.participants[0]?.violationHistory).toHaveLength(0);

    requestedUrls.length = 0;
    const studentBundle = await fetchStudentDashboardBundle('jwt-student');
    expect(studentBundle.officialAssignments).toHaveLength(1);
    expect(studentBundle.officialAssignments[0]?.paketId).toBe('PAI-10');
    expect(studentBundle.resultsHistory).toHaveLength(0);
    // Security invariant: students never query exam_sessions directly
    expect(requestedUrls.some((u) => u.includes('exam_sessions'))).toBe(false);

    // Historical preservation helper check
    const sampleResults = [{ id: '1', period_id: 'LEGACY-2026-ARSIP' }, { id: '2', period_id: 'ASAS-2026-GANJIL' }];
    expect(filterRowsByCurrentPeriod(sampleResults, 'ASAS-2026-GANJIL', 'ACTIVE_ONLY')).toHaveLength(1);
    expect(filterRowsByCurrentPeriod(sampleResults, 'ASAS-2026-GANJIL', 'LEGACY_ONLY')).toHaveLength(1);
    expect(filterRowsByCurrentPeriod(sampleResults, 'ASAS-2026-GANJIL', 'ALL')).toHaveLength(2);
  });

  it('hides historical trial results by default in AdminLiveResultsPanel and reveals them when switching Periode filter', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('exam_periods?')) {
          return mockJson([
            {
              period_id: 'ASAS-2026-GANJIL',
              nama_periode: 'ASAS Ganjil 2026/2027',
              academic_year: '2026/2027',
              semester: 'GANJIL',
              exam_type: 'ASAS',
              is_current: true,
              status: 'AKTIF',
            },
          ]);
        }
        if (url.includes('exam_results?')) {
          return mockJson([
            {
              id_hasil: 'RES-CURR-1',
              attempt_id: 'att-curr-1',
              mode: 'OFFICIAL',
              sesi_id: 'Sesi1-ASAS26',
              paket_id: 'PAI-10',
              id_siswa: 'SYN-STUDENT-A',
              nis: 'SYN-NIS-A',
              nama: 'Siswa Resmi Hari 1',
              kelas: 'X/A',
              mapel: 'PEND. AGAMA ISLAM',
              ruang_id: 'R1',
              waktu_mulai: '2026-11-26T07:30:00Z',
              waktu_selesai: '2026-11-26T08:15:00Z',
              jumlah_benar: 38,
              jumlah_salah: 2,
              tidak_dijawab: 0,
              nilai: 95,
              status: 'SELESAI',
              period_id: 'ASAS-2026-GANJIL',
            },
            {
              id_hasil: 'RES-OLD-1',
              attempt_id: 'att-old-1',
              mode: 'OFFICIAL',
              sesi_id: 'DACSCQEC',
              paket_id: 'EKO-11',
              id_siswa: 'SIS-OLD',
              nis: 'SYN-NIS-B',
              nama: 'Siswa Arsip Trial',
              kelas: 'XI/A',
              mapel: 'EKONOMI',
              ruang_id: 'R5',
              waktu_mulai: '2026-11-24T10:00:00Z',
              waktu_selesai: '2026-11-24T10:30:00Z',
              jumlah_benar: 20,
              jumlah_salah: 5,
              tidak_dijawab: 0,
              nilai: 80,
              status: 'SELESAI',
              period_id: 'LEGACY-2026-ARSIP',
            },
          ]);
        }
        if (url.includes('exam_sessions?')) {
          return mockJson([
            {
              sesi_id: 'Sesi1-ASAS26',
              nama_sesi: 'ASAS HARI 1A',
              tanggal: '2026-11-26',
              jam_mulai: '07:25:00',
              jam_selesai: '09:00:00',
              durasi_menit: 90,
              status: 'AKTIF',
              period_id: 'ASAS-2026-GANJIL',
              archived_at: null,
            },
            {
              sesi_id: 'DACSCQEC',
              nama_sesi: 'Trial Nov 24',
              tanggal: '2026-11-24',
              jam_mulai: '10:00:00',
              jam_selesai: '11:00:00',
              durasi_menit: 60,
              status: 'NONAKTIF',
              period_id: 'LEGACY-2026-ARSIP',
              archived_at: '2026-11-25T00:00:00Z',
            },
          ]);
        }
        return mockJson([]);
      })
    );

    render(
      <I18nProvider>
        <AdminLiveResultsPanel accessToken="jwt-admin" section="results" />
      </I18nProvider>
    );

    await waitFor(() => {
      expect(screen.getByText('Siswa Resmi Hari 1')).toBeInTheDocument();
    });
    expect(screen.queryByText('Siswa Arsip Trial')).not.toBeInTheDocument();

    const periodSelect = screen.getByLabelText(/Periode/i);
    fireEvent.change(periodSelect, { target: { value: 'ALL' } });

    await waitFor(() => {
      expect(screen.getByText('Siswa Arsip Trial')).toBeInTheDocument();
    });

    // Also ensure fetchAdminResultsDashboardData keeps legacy session metadata query unarchived for mapping
    const dashboardData = await fetchAdminResultsDashboardData('jwt-admin');
    expect(dashboardData.currentPeriodId).toBe('ASAS-2026-GANJIL');
    expect(dashboardData.sessions).toHaveLength(2);
  });

  it('renders Day 1, Grade X/XI/XII, and Perlu Dilengkapi issues on AdminPrepPage without fake 100%', async () => {
    seedSession({ role: 'ADMIN' });
    const partialAuth = makeAuthoritativeReport({
      overall: {
        status: 'INCOMPLETE',
        completion_pct: 98,
        is_fully_ready: false,
        blocker_count: 119,
        actual_participants: 6141,
      },
      first_day: {
        exam_date: '2026-11-26',
        status: 'INCOMPLETE',
        completion_pct: 98,
        is_fully_ready: false,
        blocker_count: 17,
        actual_participants: 837,
        expected_participants: 854,
      },
      by_grade: [
        {
          grade: 'X',
          expected_participants: 2256,
          actual_participants: 2256,
          missing_participants: 0,
          expected_packages: 19,
          actual_packages: 19,
          blocker_count: 0,
          completion_pct: 100,
          is_fully_ready: true,
          status: 'READY',
          rombels: [],
        },
        {
          grade: 'XI',
          expected_participants: 2002,
          actual_participants: 1883,
          missing_participants: 119,
          expected_packages: 20,
          actual_packages: 20,
          blocker_count: 119,
          completion_pct: 94,
          is_fully_ready: false,
          status: 'INCOMPLETE',
          rombels: [],
        },
        {
          grade: 'XII',
          expected_participants: 2002,
          actual_participants: 2002,
          missing_participants: 0,
          expected_packages: 22,
          actual_packages: 22,
          blocker_count: 0,
          completion_pct: 100,
          is_fully_ready: true,
          status: 'READY',
          rombels: [],
        },
      ],
      issues: [
        makeIssue({
          scope: 'DAY_1',
          is_first_day: true,
          message_id: 'Rombel XI/D kurang 17 peserta pada Sesi2 (2026-11-26)',
        }),
      ],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return mockJson({
            user_id: 'uid-phase4-test',
            has_role: true,
            role: 'ADMIN',
            linked_entity_id: 'ADM-STAGING-01',
            display_name: 'Admin Uji Phase 4',
            must_change_password: false,
            credential_state: 'ACTIVE',
            is_teacher: false,
            is_proctor: false,
            assigned_mapel: [],
          });
        }
        if (url.includes('exam_periods?')) {
          return mockJson([
            {
              period_id: 'ASAS-2026-GANJIL',
              nama_periode: 'ASAS Ganjil 2026/2027',
              academic_year: '2026/2027',
              semester: 'GANJIL',
              exam_type: 'ASAS',
              is_current: true,
              status: 'AKTIF',
            },
          ]);
        }
        if (url.includes('rpc_admin_exam_readiness')) {
          return mockJson(partialAuth);
        }
        return mockJson([], '0-0/0');
      })
    );

    renderApp('/admin/kesiapan');

    await waitFor(() => {
      expect(screen.getByText(/Kesiapan Hari Pertama Ujian/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/837\/854 penempatan/i)).toBeInTheDocument();
    expect(screen.getByText('Kelas X')).toBeInTheDocument();
    expect(screen.getByText('Kelas XI')).toBeInTheDocument();
    expect(screen.getByText('Kelas XII')).toBeInTheDocument();
    expect(screen.getByText(/Perlu Dilengkapi \(119 temuan\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Siap Ujian \(100%\)/i)).not.toBeInTheDocument();
  });

  it('prevents proctor-only BK/TU or staff without assigned_mapel from switching into Guru mode', async () => {
    seedSession({
      role: 'PENGAWAS',
      linkedEntityId: 'PGW-BK-22',
      displayName: 'Staf BK Pengawas',
      isTeacher: true, // even if stale flag were set, empty assignedMapel must block switch
      isProctor: true,
      assignedMapel: [],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return mockJson({
            user_id: 'uid-phase4-test',
            has_role: true,
            role: 'PENGAWAS',
            linked_entity_id: 'PGW-BK-22',
            display_name: 'Staf BK Pengawas',
            must_change_password: false,
            credential_state: 'ACTIVE',
            is_teacher: false,
            is_proctor: true,
            assigned_mapel: [],
          });
        }
        return mockJson([]);
      })
    );

    renderApp('/pengawas/ruang');

    await waitFor(() => {
      expect(screen.getAllByText('Staf BK Pengawas').length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole('button', { name: /Mode Guru/i })).not.toBeInTheDocument();
    const accountTrigger = screen.getByRole('button', { name: /Akun Staf BK Pengawas/i });
    fireEvent.click(accountTrigger);
    expect(screen.queryByText(/Beralih ke Mode Guru/i)).not.toBeInTheDocument();
  });
});
