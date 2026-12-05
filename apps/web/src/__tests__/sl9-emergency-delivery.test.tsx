import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '@/App';
import { AdminPackagesPanel } from '@/components/admin/AdminPackagesPanel';
import { AdminQuestionBankPanel } from '@/components/admin/AdminQuestionBankPanel';
import { RoleShell } from '@/components/layout/RoleShell';
import { describeAcxRequest } from '@/lib/acx/acxClient';
import { listAdminPackages, listAdminQuestions } from '@/lib/adminApi';
import {
  getWibTodayDateString,
  selectDefaultOfficialSession,
  sortStudentOfficialAssignmentsForDisplay,
} from '@/lib/officialSessionSelection';
import { TeacherWorkspacePage } from '@/pages/teacher/TeacherWorkspacePage';
import type { LiveOfficialAssignment } from '@/types/domain';

describe('SL9 Emergency Delivery Regressions (L36P)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('listAdminPackages uses rpc_list_package_question_counts + rpc_package_attempt_summary and NEVER performs unscoped questions scan', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/records/exam_periods')) {
          return new Response(JSON.stringify([{ period_id: 'ASAS-2026-GANJIL', is_current: true }]), { status: 200 });
        }
        if (url.includes('/records/question_packages')) {
          return new Response(
            JSON.stringify([
              {
                id: 'pkg-1',
                paket_id: 'BIO-10',
                nama_paket: 'Biologi X',
                mapel: 'Biologi',
                deskripsi: '',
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
        if (url.includes('/rpc/rpc_list_package_question_counts')) {
          return new Response(
            JSON.stringify([{ paket_id: 'BIO-10', active_question_count: 620, total_question_count: 625 }]),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_package_attempt_summary')) {
          return new Response(
            JSON.stringify([{ paket_id: 'BIO-10', active_attempt_count: 12, total_attempt_count: 42 }]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const rows = await listAdminPackages('jwt-guru', { teacherMode: true });
    expect(rows).toHaveLength(1);
    // Proves 500-row REST truncation is eliminated (620 > 500 preserved accurately)
    expect(rows[0]).toMatchObject({
      paket_id: 'BIO-10',
      active_question_count: 620,
      total_question_count: 625,
      active_attempt_count: 12,
      total_attempt_count: 42,
    });
    expect(requestedUrls.some((u) => u.includes('/records/questions'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/records/exam_attempts'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/rpc/rpc_list_package_question_counts'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/rpc/rpc_package_attempt_summary'))).toBe(true);
  });

  it('listAdminQuestions fetches ONLY target package metadata + rpc_admin_list_questions (no full catalog scan)', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('/records/question_packages')) {
          expect(url).toContain('paket_id=eq.ING-11');
          expect(url).toContain('limit=1');
          return new Response(
            JSON.stringify([
              {
                id: 'pkg-ing',
                paket_id: 'ING-11',
                nama_paket: 'Bahasa Inggris XI',
                mapel: 'Bahasa Inggris',
                deskripsi: '',
                durasi_menit: 90,
                mode_default: 'OFFICIAL',
                show_score_after_submit: false,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_admin_list_questions')) {
          return new Response(
            JSON.stringify([
              {
                id: 'q-31',
                package_id: 'pkg-ing',
                paket_id: 'ING-11',
                id_soal: 'SOAL-031',
                urutan: 31,
                jenis_soal: 'PG',
                pertanyaan_html: '<p>Sample</p>',
                opsi_a: 'A',
                opsi_b: 'B',
                opsi_c: 'C',
                opsi_d: 'D',
                opsi_e: '',
                kunci_jawaban: 'A',
                media_keys: [],
                poin: 1,
                status: 'AKTIF',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('/rpc/rpc_package_attempt_summary')) {
          return new Response(
            JSON.stringify([{ paket_id: 'ING-11', active_attempt_count: 3, total_attempt_count: 100 }]),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const payload = await listAdminQuestions('jwt-guru', 'ING-11', { teacherMode: true });
    expect(payload.packageMeta?.paket_id).toBe('ING-11');
    expect(payload.packageMeta?.active_question_count).toBe(1);
    expect(payload.questions).toHaveLength(1);
    expect(payload.activeAttemptCount).toBe(3);
    expect(requestedUrls.some((u) => u.includes('/rpc/rpc_list_package_question_counts'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/records/exam_periods'))).toBe(false);
  });

  it('never shows misleading empty state when TeacherWorkspacePage, AdminPackagesPanel, or AdminQuestionBankPanel fail to load', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-guru-1',
        role: 'GURU',
        linkedEntityId: 'STF-BIO-1',
        displayName: 'Guru Biologi',
        kelas: null,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        isTeacher: true,
        isProctor: true,
        assignedMapel: ['Biologi'],
        accessToken: 'jwt-guru',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-guru-1',
              has_role: true,
              role: 'GURU',
              linked_entity_id: 'STF-BIO-1',
              display_name: 'Guru Biologi',
              must_change_password: false,
              credential_state: 'ACTIVE',
              is_teacher: true,
              is_proctor: true,
              assigned_mapel: ['Biologi'],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ code: 'DB_QUERY_TIMEOUT', message: 'Kueri basis data melewati batas waktu (timeout).' }),
          { status: 504 }
        );
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/guru/bank-soal']}>
          <Routes>
            <Route path="/guru/bank-soal" element={<TeacherWorkspacePage viewMode="questions" />} />
          </Routes>
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByText(/Muat Ulang Paket Soal/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Belum ada paket soal pada mata pelajaran Anda/i)).not.toBeInTheDocument();

    render(<AdminPackagesPanel accessToken="jwt-guru" />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Muat Ulang Katalog/i })).toBeInTheDocument();
    });
    expect(screen.queryByText(/Belum ada paket soal pada filter ini/i)).not.toBeInTheDocument();

    render(<AdminQuestionBankPanel accessToken="jwt-guru" paketId="BIO-10" />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Muat Ulang Soal/i })).toBeInTheDocument();
    });
    expect(screen.queryByText(/Paket soal ini belum memiliki butir soal/i)).not.toBeInTheDocument();
  });

  it('selects today/upcoming WIB official session instead of oldest Nov 26 session', () => {
    const sessions = [
      { sesi_id: 'Sesi1-ASAS26', tanggal: '2026-11-26', jam_mulai: '07:30:00', jam_selesai: '09:00:00', status: 'AKTIF' },
      { sesi_id: 'Sesi3-ASAS26', tanggal: '2026-11-27', jam_mulai: '07:30:00', jam_selesai: '09:00:00', status: 'AKTIF' },
      { sesi_id: 'Sesi13-ASAS26', tanggal: '2026-12-03', jam_mulai: '07:30:00', jam_selesai: '09:00:00', status: 'AKTIF' },
      { sesi_id: 'Sesi14-ASAS26', tanggal: '2026-12-03', jam_mulai: '09:30:00', jam_selesai: '11:00:00', status: 'AKTIF' },
      { sesi_id: 'Sesi15-ASAS26', tanggal: '2026-12-04', jam_mulai: '07:30:00', jam_selesai: '09:00:00', status: 'AKTIF' },
    ];

    // Before Sesi13 on Dec 3 2026 07:10 WIB -> checkin open for Sesi13
    expect(selectDefaultOfficialSession(sessions, Date.parse('2026-12-03T07:10:00+07:00'))?.sesi_id).toBe('Sesi13-ASAS26');
    // During Sesi14 on Dec 3 2026 10:00 WIB -> running Sesi14
    expect(selectDefaultOfficialSession(sessions, Date.parse('2026-12-03T10:00:00+07:00'))?.sesi_id).toBe('Sesi14-ASAS26');
    // After Dec 3 sessions finish at Dec 3 2026 14:00 WIB -> upcoming tomorrow Sesi15
    expect(selectDefaultOfficialSession(sessions, Date.parse('2026-12-03T14:00:00+07:00'))?.sesi_id).toBe('Sesi15-ASAS26');
    // Dec 4 06:15 WIB (before 07:00 UTC rollover -> still 2026-12-04 in WIB!)
    expect(getWibTodayDateString(Date.parse('2026-12-04T06:15:00+07:00'))).toBe('2026-12-04');
    expect(selectDefaultOfficialSession(sessions, Date.parse('2026-12-04T06:15:00+07:00'))?.sesi_id).toBe('Sesi15-ASAS26');

    const studentAssignments: LiveOfficialAssignment[] = sessions.map((s, idx) => ({
      pesertaId: `P-${idx}`,
      sesiId: s.sesi_id,
      kodeSesi: s.sesi_id,
      namaSesi: s.sesi_id,
      tanggal: s.tanggal,
      jamMulai: s.jam_mulai,
      jamSelesai: s.jam_selesai,
      checkinOpensAt: null,
      officialStartAt: null,
      officialEndAt: null,
      paketId: `PKT-${idx}`,
      namaPaket: `Paket ${idx}`,
      mapel: 'UMUM',
      ruangId: 'R1',
      ruangNama: 'RUANG 1A',
      physicalRoomId: 'PR-01',
      ruangFisikNama: 'RUANG 1',
      durasiMenit: 90,
      showScoreAfterSubmit: false,
      attemptId: null,
      attemptStatus: idx < 2 ? 'SUBMITTED' : 'NOT_STARTED',
      startedAt: null,
      deadlineAt: null,
      isBlocked: false,
      isStopped: false,
      pendingReason: null,
      violationCount: 0,
      violationTokensUsed: 0,
      reentryTokensUsed: 0,
    }));

    const ordered = sortStudentOfficialAssignmentsForDisplay(
      studentAssignments,
      Date.parse('2026-12-03T14:00:00+07:00')
    );
    expect(ordered[0]?.sesiId).toBe('Sesi15-ASAS26');
  });

  it('localizes role switch & ACX confirmation prompts completely in Indonesian (no English RPC slug)', async () => {
    const req = describeAcxRequest(
      { kind: 'RPC', method: 'POST', target: 'rpc_switch_my_staff_role' },
      { code: 'CONFIRMATION_REQUIRED', message: '' }
    );
    expect(req.title).toContain('Ganti peran staf aktif');
    expect(req.title.toLowerCase()).not.toContain('switch my staff role');

    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-staff-1',
        role: 'PENGAWAS',
        linkedEntityId: 'STF-1',
        displayName: 'Staf Ganda',
        kelas: null,
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        isTeacher: true,
        isProctor: true,
        assignedMapel: ['Biologi'],
        accessToken: 'jwt-pengawas',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/rpc/rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-staff-1',
              has_role: true,
              role: 'PENGAWAS',
              linked_entity_id: 'STF-1',
              display_name: 'Staf Ganda',
              must_change_password: false,
              credential_state: 'ACTIVE',
              is_teacher: true,
              is_proctor: true,
              assigned_mapel: ['Biologi'],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/pengawas/ruang']}>
          <RoleShell>
            <div>Konten</div>
          </RoleShell>
        </MemoryRouter>
      </AppProviders>
    );

    const switchBtn = await screen.findByRole('button', { name: /Mode Guru/i });
    fireEvent.click(switchBtn);

    await waitFor(() => {
      expect(screen.getByText(/Konfirmasi: Beralih ke Mode Guru/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/switch my staff role/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Batal/i }));
  });
});
