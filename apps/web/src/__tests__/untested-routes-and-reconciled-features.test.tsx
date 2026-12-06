import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { RoleShell } from '@/components/layout/RoleShell';
import { RoomAdministrationPanel } from '@/components/proctor/RoomAdministrationPanel';
import { StudentExamCardDialog } from '@/components/student/StudentExamCardDialog';
import { SESSION_STORAGE_KEY } from '@/features/auth/AuthContext';
import { buildOfficialScheduleIcs } from '@/lib/icsExport';
import {
  clearLastNonExamRoute,
  getLastNonExamRoute,
  recordLastNonExamRoute,
  resolvePostLoginDestination,
} from '@/lib/lastNonExamRoute';
import type { AuthSession, LiveOfficialAssignment, UserRole } from '@/types/domain';

function makeJwt(expEpochSeconds: number): string {
  const b64 = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'uid-test', exp: expEpochSeconds })}.sig`;
}

function makeSession(role: UserRole, overrides: Partial<AuthSession> = {}): AuthSession {
  const futureExp = Math.floor((Date.now() + 3_600_000) / 1000);
  return {
    mode: 'INSFORGE_LIVE',
    userId: `uid-${role.toLowerCase()}-reconcile`,
    role,
    linkedEntityId: role === 'ADMIN' ? 'ADM-01' : role === 'PENGAWAS' ? 'PGW-01' : 'SIS-01',
    displayName: `Pengguna ${role}`,
    kelas: role === 'SISWA' ? 'XII-A' : null,
    studentNis: role === 'SISWA' ? '24001' : null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: makeJwt(futureExp),
    refreshToken: 'refresh-reconcile',
    accessTokenExpiresAt: futureExp * 1000,
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: role === 'GURU',
    isProctor: role === 'PENGAWAS',
    assignedMapel: [],
    ...overrides,
  };
}

const LocationProbe = () => {
  const loc = useLocation();
  return <span data-testid="location-probe">{loc.pathname}</span>;
};

function renderRoute(initialRoute: string) {
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[initialRoute]}>
        <AppRoutes />
        <LocationProbe />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('Untested routes & reconciled additional features', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.documentElement.dataset.uiTextSize = 'normal';
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('redirects `/` to `/login` when unauthenticated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ disableSignup: true }), { status: 200 }))
    );
    renderRoute('/');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/login');
    });
  });

  it('redirects unauthenticated `/ubah-sandi-awal` to `/login`', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ disableSignup: true }), { status: 200 }))
    );
    renderRoute('/ubah-sandi-awal');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/login');
    });
  });

  it('renders ForcePasswordChangePage on `/ubah-sandi-awal` when mustChangePassword is true', async () => {
    const mustChangeSess = makeSession('SISWA', { mustChangePassword: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: mustChangeSess.userId,
              has_role: true,
              role: 'SISWA',
              must_change_password: true,
              credential_state: 'MUST_CHANGE_PASSWORD',
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ enabled: false, items: [], disableSignup: true }), { status: 200 });
      })
    );
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(mustChangeSess));
    renderRoute('/ubah-sandi-awal');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/ubah-sandi-awal');
    });
    expect(screen.getAllByText(/Kata Sandi/i).length).toBeGreaterThan(0);
  });

  it('redirects `/ubah-sandi-awal` to `/siswa` when mustChangePassword is false', async () => {
    const activeSess = makeSession('SISWA', { mustChangePassword: false });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: activeSess.userId,
              has_role: true,
              role: 'SISWA',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('rpc_get_student_dashboard_bundle')) {
          return new Response(JSON.stringify({ official_assignments: [], practice_packages: [], results_history: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ enabled: false, items: [] }), { status: 200 });
      })
    );
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(activeSess));
    renderRoute('/ubah-sandi-awal');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/siswa');
    });
  });

  it('redirects ADMIN on `/admin` to `/admin/beranda`', async () => {
    const adminSess = makeSession('ADMIN');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: adminSess.userId,
              has_role: true,
              role: 'ADMIN',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('rpc_get_admin_readiness_summary')) {
          return new Response(JSON.stringify({}), { status: 200 });
        }
        return new Response(JSON.stringify({ enabled: false, items: [] }), { status: 200 });
      })
    );
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(adminSess));
    renderRoute('/admin');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/admin/beranda');
    });
  });

  it('blocks non-admin (SISWA) on `/admin` and renders AccessDeniedPage on wildcard `*`', async () => {
    const stuSess = makeSession('SISWA');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: stuSess.userId,
              has_role: true,
              role: 'SISWA',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ enabled: false, items: [] }), { status: 200 });
      })
    );
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(stuSess));
    renderRoute('/admin');
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Halaman Ini Khusus untuk Peran Lain|Dibatasi|Ditolak/i);
    });
    cleanup();
    window.sessionStorage.clear();
    window.localStorage.clear();

    renderRoute('/rute-tidak-terdaftar-xyz');
    await waitFor(() => {
      expect(screen.getByTestId('location-probe').textContent).toBe('/rute-tidak-terdaftar-xyz');
      expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
    });
  });

  it('builds safe RFC 5545 ICS exam schedule without sensitive secrets (ADD-SIS-02)', () => {
    const sample: LiveOfficialAssignment[] = [
      {
        pesertaId: 'PST-001',
        sesiId: 'SES-1',
        kodeSesi: 'S1',
        namaSesi: 'Sesi Pagi',
        tanggal: '2026-12-10',
        jamMulai: '07:30',
        jamSelesai: '09:00',
        officialStartAt: null,
        officialEndAt: null,
        paketId: 'MTK-X-01',
        namaPaket: 'Penilaian Akhir Matematika X',
        mapel: 'MATEMATIKA',
        ruangId: 'LAB-1-A',
        ruangNama: 'Kelompok A',
        ruangFisikNama: 'Lab Komputer 1',
        durasiMenit: 90,
        showScoreAfterSubmit: false,
        attemptId: null,
        attemptStatus: 'NOT_STARTED',
        startedAt: null,
        deadlineAt: null,
        isBlocked: false,
        isStopped: false,
        pendingReason: null,
        violationCount: 0,
        violationTokensUsed: 0,
        reentryTokensUsed: 0,
      },
    ];
    const ics = buildOfficialScheduleIcs(sample, {
      schoolName: 'SMA Negeri 1 Mlati',
      studentLabel: 'Siswa Sintetis (24001)',
      now: new Date('2026-12-06T00:00:00Z'),
    });
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).toContain('DTSTART:20261210T003000Z');
    expect(ics).toContain('DTEND:20261210T020000Z');
    expect(ics).toContain('Ujian MATEMATIKA');
    expect(ics).not.toMatch(/password|kata sandi|PIN:/i);

    render(
      <StudentExamCardDialog
        open
        onOpenChange={() => undefined}
        studentName="Siswa Sintetis"
        studentNisOrId="24001"
        kelas="X-1"
        schoolName="SMA Negeri 1 Mlati"
        schoolMotto="Motto Sekolah"
        assignments={sample}
      />
    );
    expect(screen.getByRole('button', { name: /Unduh Jadwal \(\.ics\)/i })).toBeTruthy();
  });

  it('records & restores non-exam route safely while excluding `/siswa/ujian` and respecting role & mustChangePassword (ADD-SIS-04)', () => {
    recordLastNonExamRoute('stu-1', 'SISWA', '/siswa/persiapan');
    expect(getLastNonExamRoute('stu-1', 'SISWA')).toBe('/siswa/persiapan');
    recordLastNonExamRoute('stu-1', 'SISWA', '/siswa/ujian');
    expect(getLastNonExamRoute('stu-1', 'SISWA')).toBe('/siswa/persiapan');
    recordLastNonExamRoute('stu-1', 'SISWA', '/admin/peserta');
    expect(getLastNonExamRoute('stu-1', 'SISWA')).toBe('/siswa/persiapan');
    expect(resolvePostLoginDestination('SISWA', true, 'stu-1')).toBe('/ubah-sandi-awal');
    expect(resolvePostLoginDestination('SISWA', false, 'stu-1')).toBe('/siswa/persiapan');
    clearLastNonExamRoute('stu-1', 'SISWA');
    expect(resolvePostLoginDestination('SISWA', false, 'stu-1')).toBe('/siswa');
  });

  it('inserts structured supervision handover notes into Berita Acara (ADD-PGW-04)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            attendance: [],
            incidents: [],
            attendance_history: [],
            minutes: { room_condition: 'TERTIB', general_notes: 'Sesi dimulai tepat waktu.', proctor_names_override: '', finalized_at: null, version: 1 },
          }),
          { status: 200 }
        )
      )
    );
    render(
      <RoomAdministrationPanel
        accessToken="tok-pgw"
        sesiId="SES-1"
        ruangId="R1"
        roomLabel="Ruang 1"
      />
    );
    const minutesTab = await screen.findByRole('tab', { name: /Berita Acara/i });
    fireEvent.click(minutesTab);
    fireEvent.click(screen.getByText(/Catatan Serah Terima Pengawas/i));
    fireEvent.change(screen.getByLabelText(/Pengawas Pemberi Tugas/i), { target: { value: 'Bu Sari' } });
    fireEvent.change(screen.getByLabelText(/Pengawas Penerima Tugas/i), { target: { value: 'Pak Budi' } });
    fireEvent.change(screen.getByLabelText(/Ringkasan Kondisi Ruang/i), { target: { value: '30 siswa aktif tertib' } });
    fireEvent.click(screen.getByRole('button', { name: /Sisipkan ke Berita Acara/i }));

    const notesBox = screen.getByLabelText(/Catatan Umum Berita Acara/i) as HTMLTextAreaElement;
    expect(notesBox.value).toContain('Sesi dimulai tepat waktu.');
    expect(notesBox.value).toContain('[Serah Terima Pengawas');
    expect(notesBox.value).toContain('Dari: Bu Sari -> Kepada: Pak Budi | Catatan: 30 siswa aktif tertib');
  });

  it('supports UI text-size preference and Notification Center read status outside exam workspace (ADD-UNI-01, ADD-UNI-04)', async () => {
    const adminSess = makeSession('ADMIN');
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(adminSess));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: adminSess.userId,
              has_role: true,
              role: 'ADMIN',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/api/announcements/active')) {
          return new Response(
            JSON.stringify({
              enabled: true,
              items: [
                {
                  id: 'ann-1',
                  title: 'Pengumuman Jadwal Susulan',
                  body_text: 'Sesi susulan dibuka pukul 13.00 WIB.',
                  severity: 'IMPORTANT',
                  updated_at: '2026-12-06T08:00:00Z',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/admin/beranda']}>
          <Routes>
            <Route
              path="/admin/beranda"
              element={
                <RoleShell>
                  <div>Konten Admin</div>
                </RoleShell>
              }
            />
          </Routes>
        </MemoryRouter>
      </AppProviders>
    );

    // Open Notification Center & mark item read
    const notifBtn = await screen.findByRole('button', { name: /Buka pusat notifikasi/i });
    fireEvent.click(notifBtn);
    await screen.findByText(/Pengumuman Jadwal Susulan/i);
    expect(screen.getByText('Belum dibaca')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Tandai Sudah Dibaca/i }));
    await waitFor(() => {
      expect(screen.getByText('Sudah dibaca')).toBeTruthy();
    });
    expect(
      window.localStorage.getItem(
        `mas-v4-ann-dismissed:${adminSess.userId}:ADMIN:ann-1:2026-12-06T08:00:00Z`
      )
    ).toBe('1');
    fireEvent.click(screen.getAllByRole('button', { name: /Tutup/i })[0]!);

    // Open Profil saya & toggle text size
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`Akun ${adminSess.displayName}`, 'i') }));
    fireEvent.click(screen.getByRole('button', { name: /Profil saya/i }));
    fireEvent.click(screen.getByRole('button', { name: /Besar \(112%\)/i }));
    expect(document.documentElement.dataset.uiTextSize).toBe('large');
  });
});
