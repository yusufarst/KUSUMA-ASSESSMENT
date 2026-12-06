import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminReadinessInsights } from '@/components/admin/AdminReadinessInsights';
import {
  DismissibleNotice,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { AdminStaffPanel } from '@/components/admin/AdminStaffPanel';
import { Button } from '@/components/ui/button';
import type { AuthoritativeReadinessReport } from '@/lib/periodScope';
import type { AuthSession } from '@/types/domain';

function makeAdminSession(): AuthSession {
  return {
    mode: 'INSFORGE_LIVE',
    userId: 'uid-admin-5g',
    role: 'ADMIN',
    linkedEntityId: 'ADM-5G-01',
    displayName: 'Admin Phase 5G',
    kelas: null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: 'jwt-admin-5g',
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: false,
    isProctor: false,
    assignedMapel: [],
  };
}

function makeReadyReportFor5G(): AuthoritativeReadinessReport {
  return {
    available: true,
    period: {
      period_id: 'ASAS-2026-GANJIL',
      nama_periode: 'ASAS Ganjil 2026/2027',
      academic_year: '2026/2027',
      semester: 'GANJIL',
      exam_type: 'ASAS',
    },
    methodology: 'physical_room_architecture_v3',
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
      expected_proctor_slots: 184,
      actual_proctor_slots: 184,
      expected_accounts: 427,
      actual_accounts: 427,
      expected_proctors: 28,
      ready_proctors: 28,
      capacity_violations: 0,
      schedule_conflicts: 0,
      pending_activation_accounts: 0,
      total_physical_capacity: 427,
      total_cumulative_placements: 6260,
      peak_concurrent_required_seats: 427,
      physical_rooms_count: 12,
      placement_groups_count: 24,
      rombel_count: 12,
      unique_students_placed: 427,
      expected_physical_room_slots: 184,
      actual_physical_room_slots: 184,
      unused_physical_room_slots: 8,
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
      expected_packages: 9,
      actual_packages: 9,
      expected_proctor_slots: 24,
      actual_proctor_slots: 24,
      sessions: [],
    },
    by_grade: [
      {
        grade: 'XI',
        status: 'READY',
        completion_pct: 100,
        is_fully_ready: true,
        blocker_count: 0,
        expected_students: 143,
        expected_participants: 2002,
        actual_participants: 2002,
        missing_participants: 0,
        expected_packages: 21,
        actual_packages: 21,
        rombels: [
          {
            rombel: 'XI/D',
            grade: 'XI',
            expected_students: 35,
            active_accounts: 35,
            expected_participants: 490,
            actual_participants: 490,
            missing_participants: 0,
            first_day_expected: 70,
            first_day_actual: 70,
            completion_pct: 100,
            blocker_count: 0,
            status: 'READY',
            physical_rooms: ['RUANG 12'],
            placement_groups: ['R23', 'R24'],
          },
        ],
      },
    ],
    by_physical_room: [
      {
        physical_room_id: 'PR-12',
        room_number: 12,
        kode_ruang_fisik: 'RUANG-12',
        nama_ruang_fisik: 'RUANG 12',
        kapasitas_fisik: 35,
        kapasitas_status: 'PROVISIONAL_FROM_GROUPS',
        status: 'AKTIF',
        group_a_ruang_id: 'R23',
        group_a_kode: 'R23',
        group_a_nama: 'RUANG 12A',
        group_a_students: 17,
        group_a_rombels: ['XI/D'],
        group_b_ruang_id: 'R24',
        group_b_kode: 'R24',
        group_b_nama: 'RUANG 12B',
        group_b_students: 18,
        group_b_rombels: ['XI/D'],
        grades: ['XI'],
        unique_students: 35,
        peak_concurrent_seats: 35,
        peak_allocated_seats: 35,
        min_remaining_physical_seats: 0,
        cumulative_placements: 490,
        active_sessions_used: 14,
        unused_sessions_count: 2,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    by_placement_group: [
      {
        ruang_id: 'R23',
        kode_ruang: 'R23',
        nama_ruang: 'RUANG 12A',
        physical_room_id: 'PR-12',
        nama_ruang_fisik: 'RUANG 12',
        group_slot: 'A',
        physical_capacity: 35,
        kapasitas: 17,
        primary_rombel: 'XI/D',
        primary_grade: 'XI',
        unique_students: 17,
        status: 'AKTIF',
        peak_required_seats: 17,
        peak_allocated_seats: 17,
        peak_concurrent_seats: 17,
        min_remaining_physical_seats: 0,
        cumulative_placements: 238,
        active_sessions_used: 14,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
      {
        ruang_id: 'R24',
        kode_ruang: 'R24',
        nama_ruang: 'RUANG 12B',
        physical_room_id: 'PR-12',
        nama_ruang_fisik: 'RUANG 12',
        group_slot: 'B',
        physical_capacity: 35,
        kapasitas: 18,
        primary_rombel: 'XI/D',
        primary_grade: 'XI',
        unique_students: 18,
        status: 'AKTIF',
        peak_required_seats: 18,
        peak_allocated_seats: 18,
        peak_concurrent_seats: 18,
        min_remaining_physical_seats: 0,
        cumulative_placements: 252,
        active_sessions_used: 14,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    physical_room_session_slots: [
      {
        sesi_id: 'Sesi4-ASAS26',
        kode_sesi: 'Sesi4',
        nama_sesi: 'ASAS HARI 2B',
        exam_date: '2026-11-27',
        jam_mulai: '09:25',
        jam_selesai: '11:00',
        physical_room_id: 'PR-12',
        kode_ruang_fisik: 'RUANG-12',
        nama_ruang_fisik: 'RUANG 12',
        kapasitas_status: 'PROVISIONAL_FROM_GROUPS',
        physical_capacity: 35,
        group_a_ruang_id: 'R23',
        group_a_nama: 'RUANG 12A',
        group_a_required: 17,
        group_b_ruang_id: 'R24',
        group_b_nama: 'RUANG 12B',
        group_b_required: 18,
        required_seats: 35,
        allocated_seats: 35,
        allocation_mode: 'AUTO',
        remaining_physical_seats: 0,
        over_physical_seats: 0,
        allocation_deficit_seats: 0,
        concurrent_window_seats: 35,
        is_overcapacity: false,
        is_intentionally_unused: false,
        effective_proctor_count: 2,
        assigned_proctors: [
          { id_pengawas: 'PGW-23', nama: 'Pengawas 23 S.Pd', ruang_id: 'R23', nama_kelompok: 'RUANG 12A' },
          { id_pengawas: 'PGW-24', nama: 'Pengawas 24 S.Pd', ruang_id: 'R24', nama_kelompok: 'RUANG 12B' },
        ],
      },
      {
        sesi_id: 'Sesi7-ASAS26',
        kode_sesi: 'Sesi7',
        nama_sesi: 'ASAS HARI 4A',
        exam_date: '2026-12-01',
        jam_mulai: '07:25',
        jam_selesai: '09:00',
        physical_room_id: 'PR-12',
        kode_ruang_fisik: 'RUANG-12',
        nama_ruang_fisik: 'RUANG 12',
        kapasitas_status: 'PROVISIONAL_FROM_GROUPS',
        physical_capacity: 35,
        group_a_ruang_id: 'R23',
        group_a_nama: 'RUANG 12A',
        group_a_required: 0,
        group_b_ruang_id: 'R24',
        group_b_nama: 'RUANG 12B',
        group_b_required: 0,
        required_seats: 0,
        allocated_seats: 0,
        allocation_mode: 'AUTO',
        remaining_physical_seats: 35,
        over_physical_seats: 0,
        allocation_deficit_seats: 0,
        concurrent_window_seats: 0,
        is_overcapacity: false,
        is_intentionally_unused: true,
        effective_proctor_count: 0,
        assigned_proctors: [],
      },
    ],
    by_rombel: [
      {
        rombel: 'XI/D',
        grade: 'XI',
        expected_students: 35,
        active_accounts: 35,
        expected_participants: 490,
        actual_participants: 490,
        missing_participants: 0,
        first_day_expected: 70,
        first_day_actual: 70,
        completion_pct: 100,
        blocker_count: 0,
        status: 'READY',
        physical_rooms: ['RUANG 12'],
        placement_groups: ['R23', 'R24'],
      },
    ],
    by_subject: [
      {
        subject: 'PAI-11',
        grades: ['XI'],
        expected_packages: 1,
        actual_packages: 1,
        blocker_count: 0,
        status: 'READY',
      },
      {
        subject: 'PAK-11',
        grades: ['XI'],
        expected_packages: 1,
        actual_packages: 1,
        blocker_count: 0,
        status: 'READY',
      },
    ],
    by_session: [
      {
        sesi_id: 'Sesi4-ASAS26',
        kode_sesi: 'Sesi4',
        nama_sesi: 'ASAS HARI 2B',
        exam_date: '2026-11-27',
        jam_mulai: '09:25',
        jam_selesai: '11:00',
        status: 'AKTIF',
        is_first_day: false,
        has_valid_token: true,
        expected_participants: 427,
        actual_participants: 427,
        blocker_count: 0,
        is_fully_ready: true,
      },
      {
        sesi_id: 'Sesi7-ASAS26',
        kode_sesi: 'Sesi7',
        nama_sesi: 'ASAS HARI 4A',
        exam_date: '2026-12-01',
        jam_mulai: '07:25',
        jam_selesai: '09:00',
        status: 'AKTIF',
        is_first_day: false,
        has_valid_token: true,
        expected_participants: 144,
        actual_participants: 144,
        blocker_count: 0,
        is_fully_ready: true,
      },
    ],
    by_date: [
      {
        exam_date: '2026-11-27',
        is_first_day: false,
        sessions_count: 1,
        expected_participants: 427,
        actual_participants: 427,
        blocker_count: 0,
        is_fully_ready: true,
      },
      {
        exam_date: '2026-12-01',
        is_first_day: false,
        sessions_count: 1,
        expected_participants: 144,
        actual_participants: 144,
        blocker_count: 0,
        is_fully_ready: true,
      },
    ],
    by_room: [],
    room_session_slots: [],
    issues: [],
  };
}

describe('Phase 5G — Compact Enterprise UI, Dashboard Consolidation & Interactive Matrix Popup', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('enforces single-line compact Button xs styling and flex-nowrap TableActionGroup', () => {
    render(
      <TableActionGroup>
        <Button size="xs" variant="primary">
          Kelola Soal
        </Button>
        <Button size="xs" variant="outline">
          Ubah
        </Button>
      </TableActionGroup>
    );

    const btn = screen.getByRole('button', { name: 'Kelola Soal' });
    expect(btn.className).toContain('h-7');
    expect(btn.className).toContain('min-h-[28px]');
    expect(btn.className).toContain('whitespace-nowrap');
    expect(btn.className).toContain('shrink-0');
    expect(btn.parentElement?.className).toContain('flex-nowrap');
  });

  it('persists DismissibleNotice state per user, period, and revisionHash, and resurfaces on revision change', () => {
    const { unmount } = render(
      <DismissibleNotice
        noticeId="day1-readiness"
        userId="uid-1"
        periodId="ASAS-2026-GANJIL"
        revisionKey="854/854"
        title="Kesiapan Hari Pertama Ujian"
      >
        Hari Pertama siap 100%
      </DismissibleNotice>
    );

    expect(screen.getByText('Hari Pertama siap 100%')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Tutup pemberitahuan/i }));
    expect(screen.queryByText('Hari Pertama siap 100%')).not.toBeInTheDocument();
    unmount();

    // Remount with same revision stays dismissed
    const secondMount = render(
      <DismissibleNotice
        noticeId="day1-readiness"
        userId="uid-1"
        periodId="ASAS-2026-GANJIL"
        revisionKey="854/854"
        title="Kesiapan Hari Pertama Ujian"
      >
        Hari Pertama siap 100%
      </DismissibleNotice>
    );
    expect(screen.queryByText('Hari Pertama siap 100%')).not.toBeInTheDocument();

    // Revision changes -> notice shows again automatically
    secondMount.rerender(
      <DismissibleNotice
        noticeId="day1-readiness"
        userId="uid-1"
        periodId="ASAS-2026-GANJIL"
        revisionKey="853/854"
        title="Kesiapan Hari Pertama Ujian"
      >
        Hari Pertama berubah
      </DismissibleNotice>
    );
    expect(screen.getByText('Hari Pertama berubah')).toBeInTheDocument();
  });

  it('defaults AdminStaffPanel to status=AKTIF (excluding LEGACY/NONAKTIF) and renders non-redundant CredentialStateBadge', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/records/proctors?')) {
          return new Response(
            JSON.stringify([
              {
                id: 'p1',
                auth_user_id: 'a1',
                id_pengawas: '1',
                nama: 'Guru Resmi 1',
                username: 'Pengawas1',
                status: 'AKTIF',
                credential_state: 'ACTIVE',
                initial_pin_printed_at: null,
                is_teacher: true,
                is_proctor: true,
                assigned_mapel: ['MATEMATIKA'],
                staff_nip: '19800101',
                identity_status: 'VERIFIED',
                created_at: '2026-11-20T00:00:00Z',
                updated_at: '2026-11-20T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(<AdminStaffPanel accessToken="jwt-admin" />);
    await waitFor(() => {
      expect(screen.getByText('Guru Resmi 1')).toBeInTheDocument();
    });

    expect(requestedUrls.some((u) => u.includes('/records/proctors?') && u.includes('status=eq.AKTIF'))).toBe(
      true
    );
    // Consolidated single badge instead of duplicate AKTIF + Akun Aktif
    expect(screen.getByText('Akun Aktif')).toBeInTheDocument();
    expect(screen.queryByText('AKTIF')).not.toBeInTheDocument();

    const statusSelect = screen.getByLabelText('Status akun') as HTMLSelectElement;
    expect(statusSelect.value).toBe('AKTIF');
    fireEvent.change(statusSelect, { target: { value: 'ALL' } });
    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes('/records/proctors?') && !u.includes('status=eq.'))).toBe(
        true
      );
    });
  });

  it('computes contextual status filter counts inside AdminPackagesPanel when selecting Grade tabs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/records/question_packages?')) {
          return new Response(
            JSON.stringify([
              {
                id: '1',
                paket_id: 'BIO-10',
                nama_paket: 'Biologi X',
                mapel: 'BIOLOGI',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
                grade: 'X',
              },
              {
                id: '2',
                paket_id: 'FIS-10',
                nama_paket: 'Fisika X',
                mapel: 'FISIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
                grade: 'X',
              },
              {
                id: '3',
                paket_id: 'MAT-11',
                nama_paket: 'Matematika XI',
                mapel: 'MATEMATIKA',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'DRAFT',
                grade: 'XI',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(<AdminPackagesPanel accessToken="jwt-admin" onOpenQuestionBank={() => undefined} />);

    await waitFor(() => {
      expect(screen.getByText('Biologi X')).toBeInTheDocument();
    });

    expect(screen.getByRole('button', { name: 'Semua Status (3)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aktif (2)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Draft (1)' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Kelas X (2)' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Semua Status (2)' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Aktif (2)' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Draft (0)' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Nonaktif (0)' })).toBeInTheDocument();
    });
  });

  it('consolidates Beranda when 100% ready (collapsible 6-step checklist + dismissible Day 1 notice)', async () => {
    window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(makeAdminSession()));
    const report = makeReadyReportFor5G();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-admin-5g',
              has_role: true,
              role: 'ADMIN',
              linked_entity_id: 'ADM-5G-01',
              display_name: 'Admin Phase 5G',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('rpc_admin_exam_readiness')) {
          return new Response(JSON.stringify(report), { status: 200 });
        }
        if (url.includes('exam_periods?')) {
          return new Response(
            JSON.stringify([
              {
                period_id: 'ASAS-2026-GANJIL',
                nama_periode: 'ASAS Ganjil 2026/2027',
                academic_year: '2026/2027',
                semester: 'GANJIL',
                exam_type: 'ASAS',
                is_current: true,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200, headers: { 'Content-Range': '0-0/0' } });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/admin/beranda']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByText(/Siap Ujian \(100%\)/i)).toBeInTheDocument();
    });

    // 6-step checklist collapsed by default when 100% READY
    expect(screen.queryByText(/1\. Akun Sekolah/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Lihat Rincian 6 Langkah Kesiapan/i }));
    expect(screen.getByText(/1\. Akun Sekolah/i)).toBeInTheDocument();

    expect(screen.queryByText(/Kesiapan Hari Pertama Ujian/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Lihat matriks kesiapan ujian/i })).toHaveAttribute('href', '/admin/kesiapan');
  });

  it('opens Matrix Cell Detail Popup with Group A & B package distribution, proctors, and 4 navigation shortcuts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('exam_participants?')) {
          return new Response(
            JSON.stringify([
              ...Array.from({ length: 15 }, (_, idx) => ({
                id_siswa: `S-R23-PAI-${idx + 1}`,
                ruang_id: 'R23',
                paket_id: 'PAI-11',
                mapel: 'PEND. AGAMA ISLAM',
              })),
              { id_siswa: 'S-R23-PAK-1', ruang_id: 'R23', paket_id: 'PAK-11', mapel: 'PEND. AGAMA KATOLIK' },
              { id_siswa: 'S-R23-PAK-2', ruang_id: 'R23', paket_id: 'PAK-11', mapel: 'PEND. AGAMA KATOLIK' },
              ...Array.from({ length: 17 }, (_, idx) => ({
                id_siswa: `S-R24-PAI-${idx + 1}`,
                ruang_id: 'R24',
                paket_id: 'PAI-11',
                mapel: 'PEND. AGAMA ISLAM',
              })),
              { id_siswa: 'S-R24-PAK-1', ruang_id: 'R24', paket_id: 'PAK-11', mapel: 'PEND. AGAMA KATOLIK' },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('question_packages?')) {
          return new Response(
            JSON.stringify([
              { paket_id: 'PAI-11', nama_paket: 'Pend. Agama Islam XI', mapel: 'PEND. AGAMA ISLAM' },
              { paket_id: 'PAK-11', nama_paket: 'Pend. Agama Katolik XI', mapel: 'PEND. AGAMA KATOLIK' },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    const report = makeReadyReportFor5G();
    render(
      <MemoryRouter>
        <AdminReadinessInsights auth={report} accessToken="jwt-admin-5g" />
      </MemoryRouter>
    );

    fireEvent.change(screen.getByLabelText('Filter tanggal ujian'), { target: { value: 'ALL' } });
    const activeCellBtn = screen.getByRole('button', {
      name: /Detail kesiapan RUANG 12 pada Sesi4 \(2026-11-27\)/i,
    });
    fireEvent.click(activeCellBtn);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Rincian Kesiapan — RUANG 12 · Sesi4/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/35 siswa/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/35 kursi/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Pengawas 23 S\.Pd/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/Pengawas 24 S\.Pd/i)).toBeInTheDocument();

    await waitFor(() => {
      expect(within(dialog).getByText('15 siswa')).toBeInTheDocument();
      expect(within(dialog).getByText('2 siswa')).toBeInTheDocument();
      expect(within(dialog).getByText('18 siswa')).toBeInTheDocument();
      expect(within(dialog).getByText('1 siswa')).toBeInTheDocument();
      expect(within(dialog).getAllByText('17 siswa').length).toBeGreaterThanOrEqual(2);
    });

    const pesertaLink = within(dialog).getByRole('link', { name: /Lihat Peserta Ujian/i });
    const proctorLink = within(dialog).getByRole('link', { name: /Kelola Penugasan Pengawas/i });
    const ruangLink = within(dialog).getByRole('link', { name: /Kelola Ruang dan Kapasitas/i });
    const sesiLink = within(dialog).getByRole('link', { name: /Lihat Sesi dan Jadwal/i });

    expect(pesertaLink).toHaveAttribute('href', '/admin/peserta?sesi_id=Sesi4-ASAS26&physical_room_id=PR-12');
    expect(proctorLink).toHaveAttribute(
      'href',
      '/admin/penugasan-pengawas?sesi_id=Sesi4-ASAS26&physical_room_id=PR-12'
    );
    expect(ruangLink).toHaveAttribute('href', '/admin/ruang?physical_room_id=PR-12&sesi_id=Sesi4-ASAS26');
    expect(sesiLink).toHaveAttribute('href', '/admin/sesi?sesi_id=Sesi4-ASAS26');

    fireEvent.click(within(dialog).getByRole('button', { name: /Tutup jendela/i }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // Also test clicking restricted/unused cell
    const khususXBtn = screen.getByRole('button', {
      name: /Detail kesiapan RUANG 12 pada Sesi7 \(2026-12-01\)/i,
    });
    fireEvent.click(khususXBtn);
    const dialog2 = await screen.findByRole('dialog');
    expect(within(dialog2).getByText(/Slot tidak terpakai/i)).toBeInTheDocument();
  });
});
