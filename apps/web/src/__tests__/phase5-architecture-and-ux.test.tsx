import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminReadinessInsights } from '@/components/admin/AdminReadinessInsights';
import { AdminBulkActionBar } from '@/components/admin/AdminSharedHelpers';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import type { AuthoritativeReadinessReport } from '@/lib/periodScope';
import { fetchProctorAssignments } from '@/lib/proctorApi';
import { detectAndNormalizeSingleKeyPgk } from '@/lib/questionSanitizer';
import { useTableSelectionState } from '@/lib/useTableSelectionState';
import { LoginPage } from '@/pages/LoginPage';
import { RepresentativeExamPage } from '@/pages/student/RepresentativeExamPage';
import { StudentDashboardPage } from '@/pages/student/StudentDashboardPage';

function makePhase5ReadinessReport(): AuthoritativeReadinessReport {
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
        grade: 'X',
        status: 'READY',
        completion_pct: 100,
        is_fully_ready: true,
        blocker_count: 0,
        expected_students: 144,
        expected_participants: 2256,
        actual_participants: 2256,
        missing_participants: 0,
        expected_packages: 18,
        actual_packages: 18,
        rombels: [
          {
            rombel: 'X/A',
            grade: 'X',
            expected_students: 36,
            active_accounts: 36,
            expected_participants: 576,
            actual_participants: 576,
            missing_participants: 0,
            first_day_expected: 72,
            first_day_actual: 72,
            completion_pct: 100,
            blocker_count: 0,
            status: 'READY',
            physical_rooms: ['RUANG 1', 'RUANG 2'],
            placement_groups: ['R1', 'R3'],
          },
        ],
      },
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
        physical_room_id: 'PR-01',
        room_number: 1,
        kode_ruang_fisik: 'RUANG-01',
        nama_ruang_fisik: 'RUANG 1',
        kapasitas_fisik: 36,
        kapasitas_status: 'PROVISIONAL_FROM_GROUPS',
        status: 'AKTIF',
        group_a_ruang_id: 'R1',
        group_a_kode: 'R1',
        group_a_nama: 'RUANG 1A',
        group_a_students: 18,
        group_a_rombels: ['X/A'],
        group_b_ruang_id: 'R2',
        group_b_kode: 'R2',
        group_b_nama: 'RUANG 1B',
        group_b_students: 18,
        group_b_rombels: ['XII/A'],
        grades: ['X', 'XII'],
        unique_students: 36,
        peak_concurrent_seats: 36,
        peak_allocated_seats: 36,
        min_remaining_physical_seats: 0,
        cumulative_placements: 540,
        active_sessions_used: 16,
        unused_sessions_count: 0,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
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
        ruang_id: 'R1',
        kode_ruang: 'R1',
        nama_ruang: 'RUANG 1A',
        physical_room_id: 'PR-01',
        nama_ruang_fisik: 'RUANG 1',
        group_slot: 'A',
        physical_capacity: 36,
        kapasitas: 18,
        primary_rombel: 'X/A',
        primary_grade: 'X',
        unique_students: 18,
        status: 'AKTIF',
        peak_required_seats: 18,
        peak_allocated_seats: 18,
        peak_concurrent_seats: 18,
        min_remaining_physical_seats: 0,
        cumulative_placements: 288,
        active_sessions_used: 16,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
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
    ],
    physical_room_session_slots: [
      {
        sesi_id: 'Sesi1-ASAS26',
        kode_sesi: 'Sesi1',
        nama_sesi: 'ASAS HARI 1A',
        exam_date: '2026-11-26',
        jam_mulai: '07:25',
        jam_selesai: '09:00',
        physical_room_id: 'PR-01',
        kode_ruang_fisik: 'RUANG-01',
        nama_ruang_fisik: 'RUANG 1',
        kapasitas_status: 'PROVISIONAL_FROM_GROUPS',
        physical_capacity: 36,
        group_a_ruang_id: 'R1',
        group_a_nama: 'RUANG 1A',
        group_a_required: 18,
        group_b_ruang_id: 'R2',
        group_b_nama: 'RUANG 1B',
        group_b_required: 18,
        required_seats: 36,
        allocated_seats: 36,
        allocation_mode: 'AUTO',
        remaining_physical_seats: 0,
        over_physical_seats: 0,
        allocation_deficit_seats: 0,
        concurrent_window_seats: 36,
        is_intentionally_unused: false,
        is_overcapacity: false,
        effective_proctor_count: 1,
        assigned_proctors: [],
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
        is_intentionally_unused: true,
        is_overcapacity: false,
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
        sesi_id: 'Sesi1-ASAS26',
        kode_sesi: 'Sesi1',
        nama_sesi: 'ASAS HARI 1A',
        exam_date: '2026-11-26',
        jam_mulai: '07:25',
        jam_selesai: '09:00',
        status: 'AKTIF',
        is_first_day: true,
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
        exam_date: '2026-11-26',
        is_first_day: true,
        sessions_count: 2,
        expected_participants: 854,
        actual_participants: 854,
        blocker_count: 0,
        is_fully_ready: true,
      },
      {
        exam_date: '2026-12-01',
        is_first_day: false,
        sessions_count: 2,
        expected_participants: 288,
        actual_participants: 288,
        blocker_count: 0,
        is_fully_ready: true,
      },
    ],
    by_room: [],
    room_session_slots: [],
    issues: [],
  };
}

const BulkSelectionHarness: React.FC = () => {
  const rows = [
    { id: 'ROW-51', label: 'Siswa 51' },
    { id: 'ROW-52', label: 'Siswa 52' },
  ];
  const allFilteredIds = ['ROW-1', 'ROW-2', 'ROW-51', 'ROW-52'];
  const selection = useTableSelectionState('filter-v1');

  return (
    <div>
      <AdminBulkActionBar
        selectedCount={selection.selectedKeys.size}
        pageSelectedCount={rows.filter((r) => selection.selectedKeys.has(r.id)).length}
        pageTotalCount={rows.length}
        totalFilteredCount={allFilteredIds.length}
        allFilteredMode={selection.allFilteredMode}
        onSelectAllFiltered={() => selection.selectAllFiltered(allFilteredIds)}
        onClearSelection={selection.clearSelection}
        itemLabel="peserta"
      >
        <button type="button">Aksi Massal Uji</button>
      </AdminBulkActionBar>
      <ResponsiveDataTable
        caption="Tabel uji penomoran berurutan"
        rows={rows}
        getRowKey={(r) => r.id}
        rowNumberOffset={50}
        selection={{
          selectedKeys: selection.selectedKeys,
          onToggleRow: selection.toggleRow,
          onToggleAllPage: selection.toggleAllPage,
          rowSelectionLabel: (r) => r.label,
        }}
        columns={[
          { key: 'label', header: 'Nama', isRowHeader: true, render: (r) => r.label },
        ]}
      />
    </div>
  );
};

describe('MAS V4 Phase 5 — Physical Room Architecture, Question Normalization, Bulk UX & Student Flow', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('distinguishes 12 physical rooms vs 24 groups vs 12 rombel vs 427 students and filters the matrix cleanly', () => {
    const report = makePhase5ReadinessReport();
    render(
      <MemoryRouter>
        <AdminReadinessInsights auth={report} />
      </MemoryRouter>
    );

    expect(screen.getAllByText('12')).toHaveLength(2);
    expect(screen.getByText(/ruang · 427 kursi/i)).toBeInTheDocument();
    expect(screen.getByText(/24/)).toBeInTheDocument();
    expect(screen.getByText(/kelompok \(A \+ B tetap\)/i)).toBeInTheDocument();
    expect(screen.getByText(/rombel · 427 siswa/i)).toBeInTheDocument();
    expect(screen.getByText('184/184')).toBeInTheDocument();
    expect(screen.getByText(/\+8 sesi terbatas/i)).toBeInTheDocument();

    // Expand XI grade card and inspect XI/D drilldown linking physical room + R23/R24
    fireEvent.click(screen.getByRole('button', { name: /Kelas XI/i }));
    expect(screen.getByText('XI/D')).toBeInTheDocument();
    expect(screen.getByText(/RUANG 12 · Kelompok R23, R24/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Filter tanggal ujian'), { target: { value: 'ALL' } });
    // Filter matrix to PR-12 (RUANG 12)
    fireEvent.change(screen.getByLabelText('Filter ruang fisik'), {
      target: { value: 'PR-12' },
    });
    expect(screen.getByText(/1 ruang fisik × 2 sesi/i)).toBeInTheDocument();
    expect(screen.getByText('Terbatas')).toBeInTheDocument();
  });

  it('auto-normalizes single-key PGK to PG while preserving multi-key PGK untouched', () => {
    const converted = detectAndNormalizeSingleKeyPgk({
      jenis_soal: 'PGK',
      kunci_jawaban: 'd',
      pertanyaan_html: '<p>Pertanyaan contoh tunggal</p>',
    });
    expect(converted.normalizedFromSingleKeyPgk).toBe(true);
    expect(converted.jenis_soal).toBe('PG');
    expect(converted.kunci_jawaban).toBe('D');

    const keptMulti = detectAndNormalizeSingleKeyPgk({
      jenis_soal: 'PGK',
      kunci_jawaban: 'd, a, d',
      pertanyaan_html: '<p>Pertanyaan contoh jamak</p>',
    });
    expect(keptMulti.normalizedFromSingleKeyPgk).toBe(false);
    expect(keptMulti.jenis_soal).toBe('PGK');
    expect(keptMulti.kunci_jawaban).toBe('A,D');
  });

  it('renders continuous sequential No. column across page offsets and multi-scope bulk selection', () => {
    render(<BulkSelectionHarness />);

    expect(screen.getByText('51')).toBeInTheDocument();
    expect(screen.getByText('52')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Pilih semua baris di halaman ini' }));
    expect(screen.getByText('2 peserta terpilih')).toBeInTheDocument();

    const selectAllBtn = screen.getByRole('button', { name: /Pilih semua 4 peserta hasil filter/i });
    fireEvent.click(selectAllBtn);
    expect(screen.getByText('4 peserta terpilih')).toBeInTheDocument();
    expect(screen.getByText(/Cakupan: seluruh hasil filter \(4\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Bersihkan Pilihan/i }));
    expect(screen.queryByRole('button', { name: 'Aksi Massal Uji' })).not.toBeInTheDocument();
  });

  it('pairs companion groups R1 (RUANG 1A) and R2 (RUANG 1B) inside unified physical room PR-01 for proctors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/records/exam_periods?')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('/records/proctor_session_assignments?')) {
          return new Response(
            JSON.stringify([
              {
                id_penugasan: 'TUG-1',
                sesi_id: 'Sesi1-ASAS26',
                id_pengawas: 'PGW-01',
                ruang_id: 'R1',
                period_id: 'ASAS-2026-GANJIL',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/practice_proctor_assignments?')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.includes('/records/exam_sessions?')) {
          return new Response(
            JSON.stringify([
              {
                sesi_id: 'Sesi1-ASAS26',
                nama_sesi: 'ASAS HARI 1A',
                tanggal: '2026-11-26',
                jam_mulai: '07:25',
                jam_selesai: '09:00',
                durasi_menit: 90,
                period_id: 'ASAS-2026-GANJIL',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/physical_rooms?')) {
          return new Response(
            JSON.stringify([
              {
                physical_room_id: 'PR-01',
                nama_ruang_fisik: 'RUANG 1',
                kapasitas_fisik: 36,
                group_a_ruang_id: 'R1',
                group_b_ruang_id: 'R2',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/rooms?')) {
          return new Response(
            JSON.stringify([
              {
                ruang_id: 'R1',
                nama_ruang: 'RUANG 1A',
                kapasitas: 18,
                status: 'AKTIF',
                physical_room_id: 'PR-01',
                nama_ruang_fisik: 'RUANG 1',
                group_slot: 'A',
              },
              {
                ruang_id: 'R2',
                nama_ruang: 'RUANG 1B',
                kapasitas: 18,
                status: 'AKTIF',
                physical_room_id: 'PR-01',
                nama_ruang_fisik: 'RUANG 1',
                group_slot: 'B',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/question_packages?')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      })
    );

    const res = await fetchProctorAssignments('jwt-pgw-01');
    expect(res.officialAssignments).toHaveLength(1);
    expect(res.officialAssignments[0]?.physical_room_id).toBe('PR-01');
    expect(res.officialAssignments[0]?.nama_ruang_fisik).toBe('RUANG 1');
    expect(res.officialAssignments[0]?.companion_ruang_ids).toEqual(['R1', 'R2']);
    expect(res.officialAssignments[0]?.companion_group_labels).toEqual(['RUANG 1A', 'RUANG 1B']);
    expect(res.officialAssignments[0]?.physical_capacity).toBe(36);
  });

  it('renders symmetrical 50:50 Login tabs without language or theme switchers', () => {
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/login']}>
          <LoginPage />
        </MemoryRouter>
      </AppProviders>
    );

    const tablist = screen.getByRole('tablist', { name: /Pilih pintu masuk peran/i });
    expect(tablist.className).toContain('grid-cols-2');
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.className).toContain('flex-1');
    expect(tabs[1]?.className).toContain('flex-1');
    expect(screen.queryByRole('button', { name: /English|Bahasa Indonesia/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Gelap|Terang/i })).not.toBeInTheDocument();
  });

  it('shows Physical Room + Placement Group + Subject for SISWA and removes Tampilan & Bahasa menu item', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-siswa-3857',
        role: 'SISWA',
        linkedEntityId: '26011279',
        displayName: 'Siswa Kristen XI D',
        kelas: 'XI/D',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-siswa-3857',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-siswa-3857',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: '26011279',
              display_name: 'Siswa Kristen XI D',
              kelas: 'XI/D',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/records/exam_periods?')) {
          return new Response(
            JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true, status: 'AKTIF' }]),
            { status: 200 }
          );
        }
        if (url.includes('/records/exam_participants?')) {
          return new Response(
            JSON.stringify([
              {
                peserta_id: 'PST-279',
                sesi_id: 'Sesi4-ASAS26',
                paket_id: 'PAK-11',
                mapel: 'PEND. AGAMA KRISTEN',
                ruang_id: 'R23',
                status: 'AKTIF',
                pilihan_status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/rooms?')) {
          return new Response(
            JSON.stringify([
              {
                ruang_id: 'R23',
                nama_ruang: 'RUANG 12A',
                physical_room_id: 'PR-12',
                nama_ruang_fisik: 'RUANG 12',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/records/question_packages?')) {
          return new Response(
            JSON.stringify([
              {
                paket_id: 'PAK-11',
                nama_paket: 'PAK-11 ASAS 2026',
                mapel: 'PEND. AGAMA KRISTEN',
                deskripsi: 'Agama Kristen XI',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
                period_id: 'ASAS-2026-GANJIL',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa']}>
          <StudentDashboardPage />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByText('RUANG 12')).toBeInTheDocument();
    });
    expect(screen.getByText(/RUANG 12A \(R23\)/i)).toBeInTheDocument();
    expect(screen.getByText('Sesi4-ASAS26')).toBeInTheDocument();
    expect(screen.getByText('PEND. AGAMA KRISTEN')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Akun Siswa Kristen XI D/i }));
    expect(screen.getByRole('button', { name: /Ubah Kata Sandi/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Tampilan & Bahasa/i })).not.toBeInTheDocument();
  });

  it('shows active Subject + Session in exam bar, persists A-/A+ font size per user, and omits theme/language toggles', async () => {
    const attemptId = '00000000-0000-4000-8000-000000000505';
    const nowIso = new Date().toISOString();
    const deadlineIso = new Date(Date.now() + 3_600_000).toISOString();

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-exam-p5',
        role: 'SISWA',
        linkedEntityId: '990501',
        displayName: 'Siswa Uji Tampilan',
        kelas: 'XI/D',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-exam-p5',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'Sesi1-ASAS26',
          paketId: 'MAT-11',
          attemptId,
          namaPaket: 'Matematika XI',
          mapel: 'MATEMATIKA WAJIB',
          ruangId: 'R23',
        },
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-exam-p5',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: '990501',
              display_name: 'Siswa Uji Tampilan',
              kelas: 'XI/D',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_sync_server_time')) {
          return new Response(JSON.stringify({ server_now: nowIso }), { status: 200 });
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              attempt_code: 'Sesi1-ASAS26:MAT-11:990501',
              mode: 'OFFICIAL',
              sesi_id: 'Sesi1-ASAS26',
              paket_id: 'MAT-11',
              id_siswa: '990501',
              ruang_id: 'R23',
              status: 'IN_PROGRESS',
              first_login_at: nowIso,
              started_at: nowIso,
              deadline_at: deadlineIso,
              submitted_at: null,
              reset_count: 0,
              answer_reset_at: null,
              server_now: nowIso,
              violation_state: {
                violation_count: 0,
                violation_tokens_used: 0,
                reentry_tokens_used: 0,
                has_active_token: false,
                token_purpose: null,
                token_expires_at: null,
                pending_grace_until: null,
                pending_reason: null,
                is_blocked: false,
                is_stopped: false,
                last_heartbeat_at: nowIso,
                last_violation_reason: null,
              },
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_attempt_questions')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'OFFICIAL',
              paket_id: 'MAT-11',
              started_at: nowIso,
              deadline_at: deadlineIso,
              answer_reset_at: null,
              reset_count: 0,
              server_now: nowIso,
              questions: [
                {
                  id: 'q-mat-1',
                  id_soal: 'SOAL-001',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Tentukan nilai x dari persamaan 2x + 4 = 10.</p>',
                  opsi_a: '2',
                  opsi_b: '3',
                  opsi_c: '4',
                  opsi_d: '5',
                  opsi_e: '',
                  poin: 1,
                },
              ],
              saved_answers: [],
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_fetch_realtime_events')) {
          return new Response(JSON.stringify({ events: [], last_id: 0 }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      })
    );

    const firstRender = render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getAllByText(/MATEMATIKA WAJIB/i).length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText(/Sesi 1/i).length).toBeGreaterThan(0);

    // WCAG 2.5.3 Label in Name: the accessible name starts with the visible text ("A+" / "A−").
    const btnIncrease = screen.getByRole('button', { name: /^A\+ .*perbesar ukuran huruf soal$/i });
    const btnDecrease = screen.getByRole('button', { name: /^A[-−] .*perkecil ukuran huruf soal$/i });
    expect(btnDecrease).toBeDisabled();

    fireEvent.click(btnIncrease);
    expect(window.localStorage.getItem('mas_v4_exam_font_size:uid-exam-p5')).toBe('medium');

    fireEvent.click(btnIncrease);
    expect(window.localStorage.getItem('mas_v4_exam_font_size:uid-exam-p5')).toBe('large');
    expect(btnIncrease).toBeDisabled();

    // Open Aksara dialog and confirm NO Tema Layar / language toggles remain for students
    fireEvent.click(screen.getByRole('button', { name: /Aa — Pengaturan ukuran huruf dan aksara soal/i }));
    expect(screen.getByText(/Pilihan Aksara Soal/i)).toBeInTheDocument();
    expect(screen.queryByText(/Tema Layar/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Bahasa/i)).not.toBeInTheDocument();

    firstRender.unmount();

    // Remount and verify persisted font size ('large') is restored
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa/ujian']}>
          <RepresentativeExamPage armingDelayMs={60_000} />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /^A\+ .*perbesar ukuran huruf soal$/i })
      ).toBeDisabled();
    });
  });
});
