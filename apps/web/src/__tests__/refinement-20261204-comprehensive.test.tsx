import fs from 'node:fs';
import path from 'node:path';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminAccountsPanel } from '@/components/admin/AdminAccountsPanel';
import { AdminReadinessInsights } from '@/components/admin/AdminReadinessInsights';
import { saveAttemptMeta, saveContinuityNonce, resetInMemoryExamStorageForTest } from '@/lib/examStorage';
import { translateInsforgeError } from '@/lib/insforge';
import type { AuthoritativeReadinessReport } from '@/lib/periodScope';

function buildDynamicNon12ReadinessReport(): AuthoritativeReadinessReport {
  return {
    available: true,
    period: {
      period_id: 'PAT-2027-GENAP',
      nama_periode: 'PAT Genap 2027',
      academic_year: '2026/2027',
      semester: 'GENAP',
      exam_type: 'PAT',
    },
    methodology: 'physical_room_architecture_v3',
    overall: {
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 960,
      actual_participants: 960,
      expected_packages: 18,
      actual_packages: 18,
      expected_sessions: 10,
      actual_sessions: 10,
      expected_proctor_slots: 50,
      actual_proctor_slots: 50,
      expected_accounts: 160,
      actual_accounts: 160,
      expected_proctors: 10,
      ready_proctors: 10,
      capacity_violations: 0,
      schedule_conflicts: 0,
      pending_activation_accounts: 0,
      total_physical_capacity: 180,
      total_cumulative_placements: 960,
      peak_concurrent_required_seats: 160,
      physical_rooms_count: 5,
      placement_groups_count: 8,
      rombel_count: 6,
      unique_students_placed: 160,
      expected_physical_room_slots: 50,
      actual_physical_room_slots: 50,
      unused_physical_room_slots: 0,
    },
    first_day: {
      exam_date: '2027-06-01',
      status: 'READY',
      completion_pct: 100,
      is_fully_ready: true,
      blocker_count: 0,
      expected_participants: 160,
      actual_participants: 160,
      expected_sessions: 2,
      actual_sessions: 2,
      expected_packages: 4,
      actual_packages: 4,
      expected_proctor_slots: 10,
      actual_proctor_slots: 10,
      sessions: [],
    },
    by_grade: [
      {
        grade: 'Umum',
        status: 'READY',
        completion_pct: 100,
        is_fully_ready: true,
        blocker_count: 0,
        expected_students: 160,
        expected_participants: 960,
        actual_participants: 960,
        missing_participants: 0,
        expected_packages: 18,
        actual_packages: 18,
        rombels: [
          {
            rombel: 'Umum/1',
            grade: 'Umum',
            expected_students: 40,
            active_accounts: 40,
            expected_participants: 240,
            actual_participants: 240,
            missing_participants: 0,
            first_day_expected: 40,
            first_day_actual: 40,
            completion_pct: 100,
            blocker_count: 0,
            status: 'READY',
            physical_rooms: ['LAB MULTIMEDIA'],
            placement_groups: ['R7', 'R8'],
          },
        ],
      },
    ],
    by_rombel: [
      {
        rombel: 'Umum/1',
        grade: 'Umum',
        expected_students: 40,
        active_accounts: 40,
        expected_participants: 240,
        actual_participants: 240,
        missing_participants: 0,
        first_day_expected: 40,
        first_day_actual: 40,
        completion_pct: 100,
        blocker_count: 0,
        status: 'READY',
        physical_rooms: ['LAB MULTIMEDIA'],
        placement_groups: ['R7', 'R8'],
      },
    ],
    by_date: [
      {
        exam_date: '2027-06-01',
        is_first_day: true,
        sessions_count: 2,
        expected_participants: 160,
        actual_participants: 160,
        blocker_count: 0,
        is_fully_ready: true,
      },
    ],
    by_session: [
      {
        sesi_id: 'Sesi-M1',
        kode_sesi: 'S1',
        nama_sesi: 'Sesi 1 Dinamis',
        exam_date: '2027-06-01',
        is_first_day: true,
        jam_mulai: '07:30',
        jam_selesai: '09:00',
        status: 'AKTIF',
        has_valid_token: true,
        expected_participants: 160,
        actual_participants: 160,
        blocker_count: 0,
        is_fully_ready: true,
      },
    ],
    by_subject: [
      {
        subject: 'MTK-11',
        grades: ['Umum'],
        expected_packages: 1,
        actual_packages: 1,
        blocker_count: 0,
        status: 'READY',
      },
    ],
    by_room: [
      {
        ruang_id: 'R7',
        kode_ruang: 'R7',
        nama_ruang: 'Kelompok Pagi',
        kapasitas: 20,
        physical_capacity: 40,
        status: 'AKTIF',
        blocker_count: 0,
        physical_room_id: 'PR-5',
        nama_ruang_fisik: 'LAB MULTIMEDIA',
        group_slot: 'A',
        primary_rombel: 'Umum/1',
        primary_grade: 'Umum',
        unique_students: 20,
      },
    ],
    by_physical_room: [
      {
        physical_room_id: 'PR-5',
        room_number: 5,
        kode_ruang_fisik: 'LAB-MM',
        nama_ruang_fisik: 'LAB MULTIMEDIA',
        kapasitas_fisik: 40,
        kapasitas_status: 'ADMIN_VERIFIED',
        status: 'AKTIF',
        group_a_ruang_id: 'R7',
        group_a_kode: 'R7',
        group_a_nama: 'Kelompok Pagi',
        group_a_students: 20,
        group_a_rombels: ['Umum/1'],
        group_b_ruang_id: 'R8',
        group_b_kode: 'R8',
        group_b_nama: 'Kelompok Siang',
        group_b_students: 20,
        group_b_rombels: ['Umum/1'],
        grades: ['Umum'],
        unique_students: 40,
        peak_concurrent_seats: 40,
        peak_allocated_seats: 40,
        min_remaining_physical_seats: 0,
        cumulative_placements: 240,
        active_sessions_used: 10,
        unused_sessions_count: 0,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    by_placement_group: [
      {
        ruang_id: 'R7',
        kode_ruang: 'R7',
        nama_ruang: 'Kelompok Pagi',
        group_slot: 'A',
        physical_room_id: 'PR-5',
        nama_ruang_fisik: 'LAB MULTIMEDIA',
        physical_capacity: 40,
        kapasitas: 20,
        primary_rombel: 'Umum/1',
        primary_grade: 'Umum',
        unique_students: 20,
        status: 'AKTIF',
        peak_required_seats: 20,
        peak_allocated_seats: 20,
        peak_concurrent_seats: 20,
        min_remaining_physical_seats: 0,
        cumulative_placements: 120,
        active_sessions_used: 10,
        has_manual_allocation: false,
        overcapacity_slots: 0,
        blocker_count: 0,
      },
    ],
    physical_room_session_slots: [
      {
        sesi_id: 'Sesi-M1',
        kode_sesi: 'S1',
        nama_sesi: 'Sesi 1 Dinamis',
        exam_date: '2027-06-01',
        jam_mulai: '07:30',
        jam_selesai: '09:00',
        physical_room_id: 'PR-5',
        kode_ruang_fisik: 'LAB-MM',
        nama_ruang_fisik: 'LAB MULTIMEDIA',
        kapasitas_status: 'ADMIN_VERIFIED',
        physical_capacity: 40,
        group_a_ruang_id: 'R7',
        group_a_nama: 'Kelompok Pagi',
        group_a_required: 20,
        group_b_ruang_id: 'R8',
        group_b_nama: 'Kelompok Siang',
        group_b_required: 20,
        required_seats: 40,
        allocated_seats: 40,
        allocation_mode: 'AUTO',
        remaining_physical_seats: 0,
        over_physical_seats: 0,
        allocation_deficit_seats: 0,
        concurrent_window_seats: 40,
        is_intentionally_unused: false,
        is_overcapacity: false,
        effective_proctor_count: 1,
        assigned_proctors: [
          {
            id_pengawas: 'PGW-01',
            nama: 'Pengawas Lab',
            ruang_id: 'R7',
            nama_kelompok: 'Kelompok Pagi',
          },
        ],
      },
    ],
    issues: [],
  };
}

describe('MLATIGRADE L40P — Comprehensive Product Refinement Contract', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
    resetInMemoryExamStorageForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('enforces Nordic Navy — Pure White tokens in globals.css with zero legacy teal or invalid hex surfaces', () => {
    const cssPath = path.resolve(__dirname, '../styles/globals.css');
    const cssText = fs.readFileSync(cssPath, 'utf8');
    expect(cssText).toContain('#344d67');
    expect(cssText).toContain('#293e53');
    expect(cssText).toContain('#fbebec');
    expect(cssText.toLowerCase()).not.toContain('#0f766e');
    expect(cssText.toLowerCase()).not.toContain('#fceeef');
  });

  it('separates school login from examination access and routes legacy session conflicts to the school administrator', async () => {
    const user = userEvent.setup();
    let loginCallCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/public-config')) {
          return new Response(JSON.stringify({ disableSignup: true, passwordMinLength: 8, requireNumber: true }), { status: 200 });
        }
        if (url.endsWith('/functions/auth-resolve-login')) {
          loginCallCount += 1;
          if (loginCallCount === 1) {
            return new Response(
              JSON.stringify({
                error: 'ACTIVE_SESSION_EXISTS',
                message: 'Akun Anda sedang aktif masuk di perangkat lain.',
              }),
              { status: 409 }
            );
          }
          return new Response(
            JSON.stringify({
              authenticated: true,
              accessToken: 'jwt-student-ordinary-login',
              user: { id: 'uid-l40-1', email_masked: true },
              masProfile: {
                role: 'SISWA',
                linked_entity_id: '4001',
                display_name: 'Nadia Putri',
                kelas: 'XI/A',
                credential_state: 'ACTIVE',
                must_change_password: false,
              },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    window.history.pushState({}, '', '/login');
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/login']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    expect(await screen.findByRole('heading', { name: /Masuk ke KUSUMA ASSESSMENT/i })).toBeInTheDocument();
    expect(screen.getAllByText(/SMA Negeri 1 Mlati/i).length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getAllByText(/Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi/i).length
    ).toBeGreaterThanOrEqual(1);

    expect(screen.getByRole('tab', { name: /^Siswa$/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Staf Sekolah$/i })).toBeInTheDocument();

    // Decoupled login: zero exam mode selector, zero exam token input, zero unprompted transfer UI
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Kode Masuk Ujian/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId('student-transfer-recovery')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText(/NIS atau Nama Pengguna Siswa/i), '4001');
    await user.type(screen.getByLabelText(/Kata Sandi \/ PIN/i), 'SandiAman123');
    await user.click(screen.getByRole('button', { name: /^Masuk$/i }));

    expect(await screen.findByText(/Hubungi Admin Sekolah untuk memeriksa sesi/i)).toBeInTheDocument();
    expect(screen.queryByTestId('student-transfer-recovery')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Kode Pindah Perangkat/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Masuk$/i }));

    // Clean redirect to /siswa dashboard without token prompt
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Masukkan Token Ujian/i })).toBeInTheDocument();
    });
    expect(loginCallCount).toBe(2);
  });

  it('resumes an unblocked active IN_PROGRESS attempt via rpc_resume_official_exam without re-entering session token, and triggers zero anti-cheat calls on dashboard', async () => {
    const user = userEvent.setup();
    const attemptId = '99999999-9999-4999-8999-999999999901';
    const serverNow = new Date().toISOString();
    const futureDeadline = new Date(Date.now() + 45 * 60_000).toISOString();
    let resumeCalls = 0;
    let startCalls = 0;
    let violationCalls = 0;

    await saveContinuityNonce('5001', 'SesiX-2027', 'MTK-11', 'nonce-local-l40', attemptId);
    await saveAttemptMeta({
      attemptId,
      idSiswa: '5001',
      mode: 'OFFICIAL',
      sesiId: 'SesiX-2027',
      paketId: 'MTK-11',
      mapel: 'Matematika',
      namaPaket: 'Penilaian Matematika XI',
      ruangId: 'RG-1',
      continuityNonce: 'nonce-local-l40',
      answerResetAt: null,
      resetCount: 0,
      startedAt: serverNow,
      deadlineAt: futureDeadline,
      updatedAtMs: Date.now(),
    });

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-resume-5001',
        role: 'SISWA',
        linkedEntityId: '5001',
        displayName: 'Dimas Pratama',
        kelas: 'XI/B',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-resume-5001',
        emailMasked: true,
        isSyntheticPreview: false,
        activeAttemptSelection: {
          mode: 'OFFICIAL',
          sesiId: 'SesiX-2027',
          paketId: 'MTK-11',
          attemptId,
          namaPaket: 'Penilaian Matematika XI',
          mapel: 'Matematika',
          ruangId: 'RG-1',
          durasiMenit: 90,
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
              user_id: 'uid-resume-5001',
              has_role: true,
              role: 'SISWA',
              linked_entity_id: '5001',
              display_name: 'Dimas Pratama',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_periods')) {
          return new Response(
            JSON.stringify([
              { period_id: 'PAT-2027-GENAP', nama_periode: 'PAT Genap 2027', is_active: true, status: 'AKTIF' },
            ]),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_get_student_official_schedule')) {
          return new Response(
            JSON.stringify({
              period_id: 'PAT-2027-GENAP',
              server_now: serverNow,
              assignments: [
                {
                  peserta_id: 'P-5001',
                  sesi_id: 'SesiX-2027',
                  kode_sesi: 'SesiX',
                  nama_sesi: 'Sesi Matematika',
                  tanggal: '2026-12-04',
                  jam_mulai: '07:30:00',
                  jam_selesai: '09:00:00',
                  durasi_menit: 90,
                  session_status: 'AKTIF',
                  show_score_after_submit: false,
                  checkin_opens_at: serverNow,
                  official_start_at: serverNow,
                  official_end_at: futureDeadline,
                  paket_id: 'MTK-11',
                  nama_paket: 'Penilaian Matematika XI',
                  mapel: 'Matematika',
                  ruang_id: 'RG-1',
                  ruang_nama: 'RUANG 1A',
                  physical_room_id: 'PR-1',
                  ruang_fisik_nama: 'RUANG 1',
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_participants')) {
          return new Response(
            JSON.stringify([
              {
                peserta_id: 'P-5001',
                sesi_id: 'SesiX-2027',
                paket_id: 'MTK-11',
                mapel: 'Matematika',
                ruang_id: 'RG-1',
                status: 'AKTIF',
                pilihan_status: 'AKTIF',
                period_id: 'PAT-2027-GENAP',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/rooms')) {
          return new Response(
            JSON.stringify([
              {
                ruang_id: 'RG-1',
                nama_ruang: 'RUANG 1A',
                physical_room_id: 'PR-1',
                nama_ruang_fisik: 'RUANG 1',
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                paket_id: 'MTK-11',
                nama_paket: 'Penilaian Matematika XI',
                mapel: 'Matematika',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
                period_id: 'PAT-2027-GENAP',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/exam_attempts')) {
          return new Response(
            JSON.stringify([
              {
                id: attemptId,
                attempt_code: 'SesiX-2027:MTK-11:5001',
                mode: 'OFFICIAL',
                sesi_id: 'SesiX-2027',
                paket_id: 'MTK-11',
                id_siswa: '5001',
                ruang_id: 'RG-1',
                period_id: 'PAT-2027-GENAP',
                started_at: serverNow,
                deadline_at: futureDeadline,
                submitted_at: null,
                reset_count: 0,
                answer_reset_at: null,
                status: 'IN_PROGRESS',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/database/records/violation_states')) {
          return new Response(
            JSON.stringify([
              {
                attempt_id: attemptId,
                violation_count: 0,
                violation_tokens_used: 0,
                reentry_tokens_used: 0,
                pending_grace_until: null,
                pending_reason: null,
                is_blocked: false,
                is_stopped: false,
              },
            ]),
            { status: 200 }
          );
        }
        if (
          url.includes('/api/database/records/practice_package_assignments') ||
          url.includes('/api/database/records/exam_results')
        ) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith('/rpc/rpc_resume_official_exam')) {
          resumeCalls += 1;
          return new Response(
            JSON.stringify({
              allowed: true,
              attempt_id: attemptId,
              sesi_id: 'SesiX-2027',
              paket_id: 'MTK-11',
              mapel: 'Matematika',
              ruang_id: 'RG-1',
              durasi_menit: 90,
              started_at: serverNow,
              deadline_at: futureDeadline,
              continuity_nonce: 'nonce-local-l40',
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
            }),
            { status: 200 }
          );
        }
        if (url.endsWith('/rpc/rpc_start_official_exam')) {
          startCalls += 1;
        }
        if (url.endsWith('/rpc/rpc_report_violation_pending')) {
          violationCalls += 1;
        }
        if (url.endsWith('/rpc/rpc_get_attempt_state')) {
          return new Response(
            JSON.stringify({
              attempt_id: attemptId,
              mode: 'OFFICIAL',
              sesi_id: 'SesiX-2027',
              paket_id: 'MTK-11',
              id_siswa: '5001',
              ruang_id: 'RG-1',
              status: 'IN_PROGRESS',
              started_at: serverNow,
              deadline_at: futureDeadline,
              reset_count: 0,
              answer_reset_at: null,
              server_now: serverNow,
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
                last_heartbeat_at: serverNow,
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
              paket_id: 'MTK-11',
              started_at: serverNow,
              deadline_at: futureDeadline,
              answer_reset_at: null,
              reset_count: 0,
              server_now: serverNow,
              questions: [
                {
                  id: 'q-5001',
                  id_soal: 'SOAL-5001',
                  jenis_soal: 'PG',
                  pertanyaan_html: '<p>Hasil dari 2 + 3 adalah</p>',
                  opsi_a: '5',
                  opsi_b: '4',
                  opsi_c: '',
                  opsi_d: '',
                  opsi_e: '',
                  poin: 10,
                },
              ],
              saved_answers: [],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    window.history.pushState({}, '', '/siswa');
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/siswa']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    // Zero anti-cheat calls when student blurs/switches tabs on /siswa dashboard
    await screen.findByText(/Penilaian Matematika XI/i);
    window.dispatchEvent(new Event('blur'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(violationCalls).toBe(0);

    await user.click(screen.getByRole('button', { name: /^Lanjutkan Ujian$/i }));
    expect(await screen.findByText(/Lanjutkan Ujian Aktif Secara Langsung/i)).toBeInTheDocument();

    await user.click(screen.getByLabelText(/Nama, NIS, kelas, dan mata pelajaran saya benar/i));
    await user.click(screen.getByRole('button', { name: /Mulai \/ Lanjutkan Ujian Resmi/i }));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Soal Nomor 1 dari 1/i })).toBeInTheDocument();
    });
    expect(resumeCalls).toBe(1);
    expect(startCalls).toBe(0);
  });

  it('renders dynamic non-12/24/16 readiness counts without hardcoded school limits', () => {
    const dynamicReport = buildDynamicNon12ReadinessReport();
    render(
      <MemoryRouter>
        <AdminReadinessInsights auth={dynamicReport} />
      </MemoryRouter>
    );

    expect(screen.getByText(/ruang · 180 kursi/i)).toBeInTheDocument();
    expect(screen.getByText('LAB MULTIMEDIA')).toBeInTheDocument();
    expect(screen.queryByText(/Khusus Kelas X/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/12 ruang/i)).not.toBeInTheDocument();
  });

  it('displays staff multi-session controls with selective single-session vs revoke-all actions and translates 409 OCC / 429 rate-limit errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/database/records/user_roles')) {
          return new Response(
            JSON.stringify([
              {
                user_id: 'uid-staff-guru',
                role: 'GURU',
                linked_entity_id: 'GR-09',
                display_name: 'Ibu Sari',
                status: 'AKTIF',
                credential_state: 'ACTIVE',
                must_change_password: false,
                created_at: '2026-12-04T00:00:00Z',
                updated_at: '2026-12-04T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/api/auth/sessions/active')) {
          return new Response(
            JSON.stringify({
              sessions: [
                {
                  session_id: 'sess-laptop-1',
                  user_id: 'uid-staff-guru',
                  role: 'GURU',
                  app_role: 'GURU',
                  linked_entity_id: 'GR-09',
                  display_name: 'Ibu Sari',
                  device_id: 'Laptop-Ruang-Guru',
                  created_at: '2026-12-04T01:00:00Z',
                  last_seen_at: '2026-12-04T01:05:00Z',
                  expires_at: '2026-12-04T09:00:00Z',
                  auth_version: 2,
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    render(<AdminAccountsPanel accessToken="admin-jwt-l40" currentUserId="uid-admin-1" />);

    expect(await screen.findByText(/Laptop-Ruang-Guru/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cabut Sesi Ini/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cabut Semua/i })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Sesi Aktif Lintas Perangkat/i })).toBeInTheDocument();
    expect(screen.getByText(/Untuk siswa, pilih hanya satu sesi yang sudah diverifikasi/i)).toBeInTheDocument();

    const occ = translateInsforgeError(409, 'telah diubah oleh pengguna atau sesi lain', 'CONCURRENCY_CONFLICT');
    expect(occ.userMessage).toMatch(/diperbarui oleh pengguna atau sesi lain/i);

    const rateLim = translateInsforgeError(
      429,
      'Terlalu banyak percobaan Kode Masuk Ujian yang salah.',
      'ENTRY_TOKEN_RATE_LIMITED'
    );
    expect(rateLim.userMessage).toMatch(/Terlalu banyak percobaan/i);
  });
});
