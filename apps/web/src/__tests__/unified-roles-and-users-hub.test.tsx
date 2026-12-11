import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminAccountsPanel } from '@/components/admin/AdminAccountsPanel';
import { I18nProvider } from '@/i18n/I18nContext';
import {
  fetchAdminReadinessSummary,
  listAdminPackages,
  listAdminRooms,
  listAdminSessions,
} from '@/lib/adminApi';
import {
  fetchAdminCrossRoomMonitoring,
  fetchAdminResultsDashboardData,
} from '@/lib/adminOperationsApi';
import { fetchStudentDashboardBundle } from '@/lib/examApi';
import { revalidateMasterImportPlan, type MasterServerSnapshot } from '@/lib/masterImport/parser';
import type { StagedStudentRow } from '@/lib/masterImport/types';
import { fetchProctorAssignments } from '@/lib/proctorApi';
import type { AuthSession } from '@/types/domain';

function seedSession(overrides: Partial<AuthSession> = {}) {
  const session: AuthSession = {
    mode: 'INSFORGE_LIVE',
    userId: 'uid-staff-1',
    role: 'GURU',
    linkedEntityId: 'GR-DEMO-01',
    displayName: 'Guru Contoh MAS V4',
    kelas: null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: 'jwt-live-token',
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: true,
    isProctor: true,
    assignedMapel: ['MATEMATIKA'],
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

function mockJsonResponse(body: unknown, contentRange?: string) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...(contentRange ? { 'Content-Range': contentRange } : {}),
    },
  });
}

describe('MAS V4 — Unified Teacher/Proctor Roles, Users Hub & Clean Readiness', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('allows GURU access to /guru, switches to PENGAWAS on same account, and denies ADMIN routes', async () => {
    const guruSession = seedSession({ role: 'GURU', isTeacher: true, isProctor: true });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('rpc_teacher_exam_workspace')) return mockJsonResponse({
        rows: [{ period_id: 'UJI-A', nama_periode: 'Ujian Sintetis Guru', academic_year: '2026/2027', semester: 'GANJIL', status: 'DRAFT', package_count: 1 }],
        has_more: false,
      });
      if (url.includes('rpc_get_my_auth_context')) {
        return mockJsonResponse({
          user_id: guruSession.userId,
          has_role: true,
          role: guruSession.role,
          linked_entity_id: guruSession.linkedEntityId,
          display_name: guruSession.displayName,
          must_change_password: false,
          credential_state: 'ACTIVE',
          is_teacher: guruSession.isTeacher,
          is_proctor: guruSession.isProctor,
          assigned_mapel: guruSession.assignedMapel,
        });
      }
      if (url.includes('question_packages')) return mockJsonResponse([]);
      if (url.includes('questions')) return mockJsonResponse([]);
      if (url.includes('rpc_switch_my_staff_role')) {
        return mockJsonResponse({
          switched: true,
          user_id: 'uid-staff-1',
          role: 'PENGAWAS',
          linked_entity_id: 'GR-DEMO-01',
          is_teacher: true,
          is_proctor: true,
          assigned_mapel: ['MATEMATIKA'],
        });
      }
      return mockJsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { unmount } = renderApp('/guru');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Bank Soal Guru/i })).toBeInTheDocument();
    });
    expect(screen.getByText(/Mapel: MATEMATIKA/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Ujian Saya' }));
    expect(await screen.findByRole('link', { name: 'Ujian Sintetis Guru' })).toHaveAttribute('href', '/guru/ujian?ujian=UJI-A');

    // Switch role from header button without creating another account
    const switchBtn = screen.getByRole('button', { name: /Mode Pengawas/i });
    fireEvent.click(switchBtn);

    const confirmSwitchBtn = await screen.findByRole('button', { name: /Ya, buka Mode Pengawas/i });
    fireEvent.click(confirmSwitchBtn);

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) => String(u).includes('rpc_switch_my_staff_role'))
      ).toBe(true);
    });

    unmount();
    window.sessionStorage.clear();
    window.localStorage.clear();

    // Verify ADMIN route is denied for GURU session
    seedSession({ role: 'GURU', isTeacher: true, isProctor: false });
    guruSession.isProctor = false;
    renderApp('/admin/pengguna');
    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: /Halaman Ini Khusus untuk Peran Lain/i })
      ).toBeInTheDocument();
    });
  });

  it('renders Pengguna & Hak Akses single-purpose routes via sidebar for ADMIN', async () => {
    seedSession({
      userId: 'uid-admin-1',
      role: 'ADMIN',
      linkedEntityId: 'ADM-1',
      displayName: 'Admin Utama',
      isTeacher: false,
      isProctor: false,
      assignedMapel: [],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return mockJsonResponse({
            user_id: 'uid-admin-1',
            has_role: true,
            role: 'ADMIN',
            linked_entity_id: 'ADM-1',
            display_name: 'Admin Utama',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.includes('students?')) return mockJsonResponse([], '0-0/427');
        if (url.includes('proctors?')) return mockJsonResponse([], '0-0/12');
        if (url.includes('user_roles?')) return mockJsonResponse([], '0-0/2');
        return mockJsonResponse([], '0-0/0');
      })
    );

    renderApp('/admin/pengguna');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Daftar Akun Siswa/i })).toBeInTheDocument();
    });

    expect(screen.getByRole('link', { name: /^Daftar Siswa$/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Guru & Pengawas/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Admin$/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Aktivasi & Reset/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Impor & Rekonsiliasi/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: /Guru & Pengawas/i }));
    await waitFor(() => {
      expect(screen.getByText(/Direktori Guru & Staf/i)).toBeInTheDocument();
    });
  });

  it('lists a scoped exam with its own readiness request and keeps the draft separate from the current period', async () => {
    seedSession({ userId: 'uid-admin-1', role: 'ADMIN', linkedEntityId: 'ADM-1', displayName: 'Admin Uji' });
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
      if (url.includes('/records/exam_periods?') && url.includes('period_id=eq.DRAF-UJI')) return mockJsonResponse([{
        period_id: 'DRAF-UJI', nama_periode: 'Ujian Semester 2 Uji', academic_year: '2026/2027', semester: 'GENAP',
        exam_type: 'SAS', start_date: '2027-05-01', end_date: '2027-05-08', is_current: false, status: 'DRAFT', updated_at: '2026-12-11T00:00:00Z',
      }], '0-0/1');
      if (url.includes('rpc_admin_exam_readiness')) return mockJsonResponse({ available: false });
      return mockJsonResponse([]);
    }));
    renderApp('/admin/ujian/DRAF-UJI');
    expect(await screen.findByRole('heading', { name: 'Ujian Semester 2 Uji' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Lanjutkan Draf' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Periksa Kesiapan' }));
    expect(await screen.findByText('Kesiapan belum terverifikasi')).toBeInTheDocument();
    expect(calls.find((call) => call.url.includes('rpc_admin_exam_readiness'))?.body).toEqual({ p_period_id: 'DRAF-UJI' });
    expect(calls.find((call) => call.url.includes('rpc_admin_exam_publication_issues'))?.body).toEqual({ p_period_id: 'DRAF-UJI' });
    expect(screen.getByRole('button', { name: 'Jadikan Ujian Berjalan' })).toBeDisabled();
    expect(calls.some((call) => call.url.includes('rpc_admin_update_exam_period'))).toBe(false);
    expect(screen.getByRole('link', { name: 'Jadwal ujian ini' })).toHaveAttribute('href', '/admin/sesi?ujian=DRAF-UJI');
    expect(screen.getByRole('link', { name: 'Ekspor hasil ujian ini' })).toHaveAttribute('href', '/admin/ekspor?ujian=DRAF-UJI');
    fireEvent.click(screen.getByRole('button', { name: 'Buka Persiapan Ujian' }));
    expect(await screen.findByRole('heading', { name: 'Penempatan Peserta' })).toBeInTheDocument();
    for (const table of ['exam_sessions', 'question_packages', 'rooms', 'expected_exam_requirements']) {
      const reads = calls.filter((call) => call.url.includes(`/records/${table}?`));
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((call) => new URL(call.url).searchParams.get('period_id') === 'eq.DRAF-UJI')).toBe(true);
    }
  });

  it('accurately displays clean empty-exam readiness percentages and missing configuration warnings', async () => {
    seedSession({
      userId: 'uid-admin-1',
      role: 'ADMIN',
      linkedEntityId: 'ADM-1',
      displayName: 'Admin Utama',
      isTeacher: false,
      isProctor: false,
      assignedMapel: [],
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return mockJsonResponse({
            user_id: 'uid-admin-1',
            has_role: true,
            role: 'ADMIN',
            linked_entity_id: 'ADM-1',
            display_name: 'Admin Utama',
            must_change_password: false,
            credential_state: 'ACTIVE',
          });
        }
        if (url.includes('students?select=id') && url.includes('status=eq.AKTIF')) {
          return mockJsonResponse([{ id: 's1' }], '0-0/427');
        }
        return mockJsonResponse([], '0-0/0');
      })
    );

    renderApp('/admin/persiapan');

    await waitFor(() => {
      expect(screen.getByText(/0\/6 Langkah Siap/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Siap Ujian/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Belum ada paket soal aktif berisi soal/i)).toBeInTheDocument();
    expect(screen.getByText(/Belum ada ruang ujian aktif/i)).toBeInTheDocument();
    expect(screen.getByText(/Belum ada jadwal sesi aktif\/draft/i)).toBeInTheDocument();
    expect(screen.getByText(/Belum ada peserta ditempatkan/i)).toBeInTheDocument();
    expect(screen.getByText(/Belum ada pengawas ditugaskan ke ruang/i)).toBeInTheDocument();
  });

  it('protects the last remaining active Administrator from accidental deactivation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        mockJsonResponse([
          {
            user_id: 'uid-admin-only',
            role: 'ADMIN',
            linked_entity_id: 'ADM-MLATI-01',
            active: true,
            must_change_password: false,
            created_at: '2026-11-20T00:00:00.000Z',
            updated_at: '2026-11-20T00:00:00.000Z',
          },
        ])
      )
    );

    render(
      <I18nProvider>
        <AdminAccountsPanel accessToken="jwt-admin" currentUserId="uid-other-viewer" />
      </I18nProvider>
    );

    const deactivateBtn = await screen.findByRole('button', { name: /Nonaktifkan/i });
    expect(deactivateBtn).toBeDisabled();
  });

  it('excludes kelas=sekolah rows and reconciles existing students by NIS in master import', () => {
    const emptySnapshot: MasterServerSnapshot = {
      roomIds: new Set(),
      sessionStatuses: new Map(),
      sessionHasActiveAttempts: new Set(),
      proctorIds: new Set(),
      proctorByUsernameLower: new Map(),
      studentIds: new Set(['SIS-OLD-01']),
      studentByNis: new Map([['20260001', 'SIS-OLD-01']]),
      studentByUsernameLower: new Map([['20260001', 'SIS-OLD-01']]),
      packagesById: new Map(),
      assignmentIds: new Set(),
      assignmentTriples: new Set(),
      activeProctorSessionRooms: new Map(),
      participantIds: new Set(),
      participantTriples: new Set(),
      roomCapacities: new Map(),
      roomOccupanciesBySession: new Map(),
    };

    const makeStudentRow = (
      rowNum: number,
      idSiswa: string,
      nis: string,
      nama: string,
      kelas: string
    ): StagedStudentRow => ({
      rowKey: `SISWA::Sheet1::${rowNum}`,
      entityKind: 'SISWA',
      sheetName: 'Sheet1',
      sourceRowNumber: rowNum,
      logicalKey: idSiswa,
      summaryTitle: nama,
      summaryDetail: `${nis} · ${kelas}`,
      disposition: 'NEW',
      issues: [],
      warnings: [],
      existingAction: 'NONE',
      includeInCommit: true,
      payload: {
        id_siswa: idSiswa,
        nis,
        nama,
        kelas,
        username: nis,
        initial_password: 'PinAwal123',
        status: 'AKTIF',
      },
    });

    const plan = revalidateMasterImportPlan(
      [
        makeStudentRow(2, 'SIS-NEW-01', '20260001', 'Siswa Lama NIS Sama', 'XII/A'),
        makeStudentRow(3, 'SIS-NEW-02', '20260002', 'Siswa Baru', 'XI/D'),
        makeStudentRow(4, 'SIS-EXC-01', '000000', 'Akun Non Siswa', 'sekolah'),
      ],
      emptySnapshot,
      'INSERT_ONLY',
      {
        fileName: 'Data Terbaru Siswa.xlsx',
        detectedSheets: ['Sheet1 (SISWA)'],
        ignoredSheets: [],
      }
    );

    const byNis = new Map(
      plan.rows
        .filter((r): r is StagedStudentRow => r.entityKind === 'SISWA')
        .map((r) => [r.payload.nis, r])
    );

    expect(byNis.get('20260001')?.payload.id_siswa).toBe('SIS-OLD-01');
    expect(byNis.get('20260001')?.disposition).toBe('SKIP_EXISTING');
    expect(byNis.get('20260002')?.disposition).toBe('NEW');
    expect(byNis.get('000000')?.disposition).toBe('ERROR');
    expect(byNis.get('000000')?.includeInCommit).toBe(false);
  });

  it('excludes archived_at rows across readiness, admin lists, proctor, and student APIs while preserving historical exam_results lookups', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(String(input));
        return mockJsonResponse([], '0-0/0');
      })
    );

    await Promise.all([
      fetchAdminReadinessSummary('jwt-admin'),
      listAdminPackages('jwt-admin'),
      listAdminRooms('jwt-admin'),
      listAdminSessions('jwt-admin'),
      fetchProctorAssignments('jwt-proctor'),
      fetchStudentDashboardBundle('jwt-student'),
      fetchAdminCrossRoomMonitoring('jwt-admin'),
    ]);

    const operationalTables = [
      'question_packages?',
      'questions?',
      'rooms?',
      'exam_sessions?',
      'exam_participants?',
      'proctor_session_assignments?',
      'practice_package_assignments?',
      'practice_proctor_assignments?',
    ];

    for (const url of requestedUrls) {
      if (operationalTables.some((prefix) => url.includes(prefix))) {
        expect(url).toContain('archived_at=is.null');
      }
    }

    requestedUrls.length = 0;
    await fetchAdminResultsDashboardData('jwt-admin');
    const resultsCall = requestedUrls.find((u) => u.includes('exam_results?'));
    const sessionLookupCall = requestedUrls.find((u) => u.includes('exam_sessions?'));
    expect(resultsCall).toContain('archived_at=is.null');
    expect(sessionLookupCall).toBeDefined();
    expect(sessionLookupCall).not.toContain('archived_at=is.null');

    requestedUrls.length = 0;
    await fetchAdminResultsDashboardData('jwt-admin', { periodId: 'DRAF-UJI' });
    expect(requestedUrls.length).toBeGreaterThanOrEqual(5);
    for (const url of requestedUrls) expect(url).toContain('period_id=eq.DRAF-UJI');
  });

  it('immediately clears stale cached GURU session on focus when server revokes capabilities', async () => {
    const guruSession = seedSession({ role: 'GURU', isTeacher: true, isProctor: false });
    let revoked = false;
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          if (revoked) {
            return mockJsonResponse({
              user_id: guruSession.userId,
              has_role: false,
              role: null,
              linked_entity_id: guruSession.linkedEntityId,
              display_name: guruSession.displayName,
              must_change_password: false,
              credential_state: 'LOCKED',
              is_teacher: false,
              is_proctor: false,
              assigned_mapel: [],
            });
          }
          return mockJsonResponse({
            user_id: guruSession.userId,
            has_role: true,
            role: 'GURU',
            linked_entity_id: guruSession.linkedEntityId,
            display_name: guruSession.displayName,
            must_change_password: false,
            credential_state: 'ACTIVE',
            is_teacher: true,
            is_proctor: false,
            assigned_mapel: ['MATEMATIKA'],
          });
        }
        return mockJsonResponse([]);
      })
    );

    renderApp('/guru');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Bank Soal Guru/i })).toBeInTheDocument();
    });

    revoked = true;
    fakeNow += 30_000;
    fireEvent(window, new Event('focus'));

    await waitFor(() => {
      expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).toBeNull();
    });
  });
});
